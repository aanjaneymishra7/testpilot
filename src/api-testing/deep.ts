/**
 * Round 32: deep API checks ("needle in a haystack").
 *  - ownership discovery: each identity's own object ids, learned from list endpoints (GET /accounts -> [101]); used to
 *    fill path/query/body ids with REAL values (never guessed), so object-level checks reach real data
 *  - cross-user read (BOLA) on nested paths and id query parameters, cross-user write/delete (delete only on objects the run created)
 *  - forged JWTs (alg "none", tampered signature), blind time-based SQL injection, CORS for Origin "null",
 *    user enumeration on login, unbounded page sizes returning other users' data, reflected script in HTML error pages
 * All active checks run only in active mode (verified domain + aggressive), like the rest of the attack suite.
 */
import type { Endpoint, ApiModel } from './spec.js';
import { buildRequest, exampleFromSchema, TEST_MARK } from './examples.js';
import type { Identity, ApiResponse, Evidence } from './client.js';

type Send = (req: ReturnType<typeof buildRequest>, id?: Identity, extra?: Record<string, string>) => Promise<{ result: any; evidence: Evidence }>;
type Add = (f: { type: string; severity: 'critical' | 'major' | 'minor' | 'info'; endpoint: string; url?: string; message: string; evidence: Evidence[] }) => void;
export interface DeepCtx { model: ApiModel; targetUrl: string; send: Send; add: Add; test: (name: string, what: string, endpoint: string) => void;
  users: Identity[]; ownIds: Map<string, string>; knownUsernames: string[]; loginLike: RegExp;
  /** a finding about this endpoint already exists (avoid reporting the same hole twice) */ already: (endpoint: string, re: RegExp) => boolean; }

const parse = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
const ok2xx = (r: any): r is ApiResponse => r?.ok === true && r.status >= 200 && r.status < 300;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const firstArray = (b: any, depth = 0): any[] | undefined => {
  if (Array.isArray(b)) return b; if (!b || typeof b !== 'object' || depth > 2) return undefined;
  for (const k of ['data', 'items', 'results', 'content', 'records', 'rows', ...Object.keys(b)]) { const a = firstArray(b[k], depth + 1); if (a) return a; }
  return undefined;
};
const idOf = (o: any) => { const v = o && typeof o === 'object' ? (o.id ?? o._id ?? o.uuid) : undefined; return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined; };
/** '/accounts/{id}/transactions' + 'id' -> '/accounts' */
export const collectionOf = (path: string, param: string) => path.slice(0, Math.max(0, path.indexOf(`{${param}}`))).replace(/\/+$/, '');
const lastSeg = (p: string) => p.split('/').filter(Boolean).pop() ?? '';

/** Each identity's own ids per collection path, from list endpoints (GET without path params). */
export class Ownership {
  private m = new Map<string, Map<string, string[]>>();
  set(who: string, coll: string, ids: string[]) { if (!this.m.has(who)) this.m.set(who, new Map()); this.m.get(who)!.set(coll, ids.slice(0, 20)); }
  ids(who: string | undefined, coll: string) { return (who && this.m.get(who)?.get(coll)) || []; }
  /** a collection whose last segment starts with the stem ("account" -> "/accounts", "/v1/accounts") */
  byStem(who: string | undefined, stem: string) { if (!who || !stem) return undefined; const s = stem.toLowerCase();
    for (const [c, ids] of this.m.get(who) ?? []) if (ids.length && lastSeg(c).toLowerCase().replace(/[-_]/g, '').startsWith(s)) return { coll: c, ids }; return undefined; }
  all(who: string) { return [...(this.m.get(who) ?? new Map()).values()].flat(); }
}

export async function discover(c: DeepCtx): Promise<Ownership> {
  const own = new Ownership();
  const lists = c.model.endpoints.filter(e => e.method === 'GET' && !e.params.some(p => p.in === 'path' || (p.in === 'query' && p.required)) && !c.loginLike.test(e.path)).slice(0, 30);
  for (const who of c.users) for (const e of lists) {
    c.test('Ownership discovery', `Lists ${e.id} as ${who.name} to learn which objects are theirs (their real ids are used for the access-control tests, never guessed ones)`, e.id);
    const { result } = await c.send(buildRequest(e, c.targetUrl), who);
    if (!ok2xx(result)) continue;
    const arr = firstArray(parse(result.body)); const ids = (arr ?? []).map(idOf).filter((x): x is string => !!x);
    if (ids.length) own.set(who.name, e.path.replace(/\/+$/, ''), ids);
  }
  return own;
}

/** Path values from the identity's own objects: every path param must resolve, else undefined. */
export function pathValues(e: Endpoint, who: Identity | undefined, own: Ownership, ownId?: string): Record<string, string> | undefined {
  const ps = e.params.filter(p => p.in === 'path'); if (!ps.length || !who) return undefined; const out: Record<string, string> = {};
  for (const p of ps) { const coll = collectionOf(e.path, p.name); const ids = own.ids(who.name, coll);
    const v = ids[0] ?? (ps.length === 1 && ownId && /\/(users?|members?|accounts?|profiles?|customers?)$/i.test(coll) ? ownId : undefined) ?? own.byStem(who.name, p.name.replace(/_?id$/i, ''))?.ids[0];
    if (!v) return undefined; out[p.name] = v; }
  return out;
}
/** Query values for id-like params (accountId=...) from the identity's own objects. */
export function queryValues(e: Endpoint, who: Identity | undefined, own: Ownership): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const p of e.params.filter(x => x.in === 'query')) { const stem = /^(.+?)_?id$/i.exec(p.name)?.[1]; const hit = stem && own.byStem(who?.name, stem); if (hit) out[p.name] = hit.ids[0]; }
  return Object.keys(out).length ? out : undefined;
}
/** Fills id-like body fields with the identity's own ids (from/to accounts, payeeId...). */
export function fillBodyIds(body: unknown, schema: any, who: Identity | undefined, own: Ownership): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !schema?.properties) return body; const b: Record<string, unknown> = { ...(body as any) };
  const acct = (() => { for (const st of ['account', 'wallet', 'card']) { const h = own.byStem(who?.name, st); if (h) return h; } return undefined; })();
  for (const [k, s] of Object.entries(schema.properties as Record<string, any>)) {
    if (!s || !['integer', 'string', 'number'].includes(s.type)) continue;
    const stem = /^(.+?)_?id$/i.exec(k)?.[1]; let h = stem ? own.byStem(who?.name, stem) : undefined;
    if (!h && /^(from|to|source|destination|src|dst|sender|recipient|debit|credit)(_?account)?(_?id)?$/i.test(k)) h = acct;
    if (!h) continue; const v = /^(to|destination|dst|recipient|credit)/i.test(k) ? (h.ids[1] ?? h.ids[0]) : h.ids[0];
    b[k] = s.type === 'string' ? v : Number.isFinite(Number(v)) ? Number(v) : v;
  }
  return b;
}

const sameData = (a: string, b: string) => { const x = norm(a), y = norm(b); return x.length > 2 && x === y; };
const b64u = (s: string) => Buffer.from(s).toString('base64url');

export async function deepActive(c: DeepCtx, own: Ownership) {
  const [A, B] = c.users; const E = c.model.endpoints;
  // ---------- cross-user read on nested paths / id query params ----------
  if (A && B) for (const e of E.filter(x => x.method === 'GET')) {
    const pv = pathValues(e, A, own, c.ownIds.get(A.name)); const qv = queryValues(e, A, own);
    if (!pv && !qv) continue;
    const used = [...Object.values(pv ?? {}), ...Object.values(qv ?? {})]; const bOwn = new Set(own.all(B.name));
    if (used.every(v => bOwn.has(v))) continue;                         // shared object: not a cross-user test
    c.test('Cross-user access (BOLA)', `${B.name} requests ${e.id} with ${A.name}'s own ids (${used.join(', ')}); it must be refused`, e.id);
    const base = await c.send(buildRequest(e, c.targetUrl, { pathValues: pv, query: qv }), A); if (!ok2xx(base.result)) continue;
    const other = await c.send(buildRequest(e, c.targetUrl, { pathValues: pv, query: qv }), B);
    if (ok2xx(other.result) && sameData(base.result.body, other.result.body) && norm(other.result.body) !== '[]' && norm(other.result.body) !== '{}' && !c.already(e.id, /Broken object-level authorisation: .* can read/))
      c.add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: base.evidence.request.url, message: `Broken object-level authorisation: ${B.name} can read ${A.name}'s data through ${e.id} (${qv ? 'id in the query' : 'id in the path'})`, evidence: [base.evidence, other.evidence] });
  }
  // ---------- cross-user write (PATCH/PUT on A's object by B; A's original is restored) ----------
  if (A && B) for (const e of E.filter(x => ['PATCH', 'PUT'].includes(x.method))) {
    const pv = pathValues(e, A, own, c.ownIds.get(A.name)); if (!pv || Object.values(pv).every(v => own.all(B.name).includes(v))) continue;
    const getE = E.find(x => x.method === 'GET' && x.path === e.path);
    const before = getE ? await c.send(buildRequest(getE, c.targetUrl, { pathValues: pv }), A) : undefined;
    const ex = (e.body?.example ?? exampleFromSchema(e.body?.schema) ?? {}) as Record<string, unknown>;
    const body: Record<string, unknown> = { ...(typeof ex === 'object' && ex ? ex : {}) };
    for (const [k, s] of Object.entries((e.body?.schema?.properties ?? {}) as Record<string, any>)) if (s?.type === 'string') body[k] = `${TEST_MARK}-bola`.slice(0, s.maxLength ?? 40);
    c.test('Cross-user change (BOLA)', `${B.name} changes ${A.name}'s object with ${e.id}; it must be refused (A's original values are put back afterwards)`, e.id);
    const r = await c.send(buildRequest(e, c.targetUrl, { pathValues: pv, body }), B);
    if (ok2xx(r.result)) {
      c.add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: r.evidence.request.url, message: `Broken object-level authorisation: ${B.name} can CHANGE ${A.name}'s object with ${e.id}`, evidence: [r.evidence] });
      const orig = before && ok2xx(before.result) ? parse(before.result.body) : undefined;
      if (orig && typeof orig === 'object') { const restore: Record<string, unknown> = {}; for (const k of Object.keys(body)) if (k in orig) restore[k] = orig[k];
        if (Object.keys(restore).length) await c.send(buildRequest(e, c.targetUrl, { pathValues: pv, body: restore }), A); }
    }
  }
  // ---------- cross-user delete: only an object A creates now ----------
  if (A && B) for (const d of E.filter(x => x.method === 'DELETE' && x.params.filter(p => p.in === 'path').length === 1)) {
    const coll = collectionOf(d.path, d.params.find(p => p.in === 'path')!.name); const post = E.find(x => x.method === 'POST' && x.path.replace(/\/+$/, '') === coll && x.body);
    if (!post) continue;
    const mk = await c.send(buildRequest(post, c.targetUrl, { body: fillBodyIds(post.body!.example ?? exampleFromSchema(post.body!.schema), post.body!.schema, A, own) }), A);
    const id = ok2xx(mk.result) ? idOf(parse(mk.result.body)) : undefined; if (!id) continue;
    const pname = d.params.find(p => p.in === 'path')!.name;
    c.test('Cross-user delete (BOLA)', `${A.name} creates a test object with ${post.id}; ${B.name} tries to delete it with ${d.id}; it must be refused`, d.id);
    const r = await c.send(buildRequest(d, c.targetUrl, { pathValues: { [pname]: id } }), B);
    if (ok2xx(r.result)) c.add({ type: 'api-authz', severity: 'critical', endpoint: d.id, url: r.evidence.request.url, message: `Broken object-level authorisation: ${B.name} can DELETE ${A.name}'s objects with ${d.id}`, evidence: [mk.evidence, r.evidence] });
    else await c.send(buildRequest(d, c.targetUrl, { pathValues: { [pname]: id } }), A);   // clean up
  }
  // ---------- forged JWTs ----------
  const probe = E.find(e => e.method === 'GET' && e.requiresAuth !== false && !e.params.some(p => p.in === 'path' || (p.in === 'query' && p.required)));
  if (A?.kind === 'bearer' && A.value && /^[\w-]+\.[\w-]+\.[\w-]*$/.test(A.value) && probe) {
    const [h, p, s] = A.value.split('.'); const hd = parse(Buffer.from(h, 'base64url').toString());
    const base = await c.send(buildRequest(probe, c.targetUrl), A);
    if (ok2xx(base.result)) {
      const forged: Array<[string, string]> = [[`${b64u(JSON.stringify({ ...(hd ?? {}), alg: 'none' }))}.${p}.`, 'alg "none" (no signature)'], [`${h}.${p}.${(s ?? '').slice(0, -4) + (s?.endsWith('AAAA') ? 'BBBB' : 'AAAA')}`, 'a tampered signature']];
      for (const [tok, what] of forged) {
        c.test('Forged token', `Calls ${probe.id} with ${A.name}'s token re-made with ${what}; it must be refused (401)`, probe.id);
        const r = await c.send(buildRequest(probe, c.targetUrl), { name: `${A.name} (forged)`, kind: 'bearer', value: tok });
        if (ok2xx(r.result) && sameData(base.result.body, r.result.body)) c.add({ type: 'api-auth', severity: 'critical', endpoint: probe.id, url: r.evidence.request.url,
          message: `The API accepts a login token with ${what}: anyone can make tokens for any user (JWT signature not checked)`, evidence: [r.evidence] });
      }
    }
  }
  // ---------- CORS: Origin "null" (sandboxed iframes, file:// pages) ----------
  if (A && probe && !c.already('*', /reflects (the|any) Origin/)) { c.test('CORS (null origin)', `Calls ${probe.id} with Origin: null; credentials must not be allowed for it`, probe.id);
    const r = await c.send(buildRequest(probe, c.targetUrl), A, { origin: 'null' });
    if (r.result.ok && r.result.headers['access-control-allow-origin'] === 'null' && /true/i.test(r.result.headers['access-control-allow-credentials'] ?? ''))
      c.add({ type: 'api-cors', severity: 'critical', endpoint: '*', url: r.evidence.request.url, message: 'CORS: the API allows Origin "null" with credentials (any sandboxed iframe or local file gets the logged-in data)', evidence: [r.evidence] }); }
  // ---------- blind time-based SQL injection on string query params ----------
  let probes = 0;
  for (const e of E.filter(x => x.method === 'GET')) for (const p of e.params.filter(x => x.in === 'query' && (!x.schema || x.schema.type === 'string'))) {
    if (probes++ >= 8) break; const who = A; const pv = pathValues(e, who, own, who && c.ownIds.get(who.name)); if (e.params.some(x => x.in === 'path') && !pv) continue;
    const req = (v: string) => buildRequest(e, c.targetUrl, { pathValues: pv, query: { ...(queryValues(e, who, own) ?? {}), [p.name]: v } });
    const t = async (v: string) => { const r = await c.send(req(v), who); return r.result.ok ? r.result.ms as number : -1; };
    c.test('Blind SQL injection (timing)', `Sends sleep payloads (SLEEP, pg_sleep, WAITFOR DELAY) in "${p.name}" of ${e.id}; the answer time must not grow`, e.id);
    const base = Math.max(await t('tp'), await t('tp2')); if (base < 0) continue;
    for (const pl of ["' OR SLEEP(3)-- -", "'; SELECT pg_sleep(3)--", "' AND 1=(SELECT 1 FROM pg_sleep(3))--", "'; WAITFOR DELAY '0:0:3'--"]) {
      const t1 = await t(pl); if (t1 < base + 2500) continue; const t2 = await t(pl);
      if (t2 >= base + 2500) { const ev = await c.send(req(pl), who);
        c.add({ type: 'api-injection', severity: 'critical', endpoint: e.id, url: ev.evidence.request.url, message: `${e.id}: blind SQL injection in "${p.name}": a sleep payload delayed the answer by ~${Math.round((Math.min(t1, t2) - base) / 1000)} s, twice (the database runs injected code)`, evidence: [ev.evidence] }); break; }
    }
  }
  // ---------- unbounded page size ----------
  const meId = A && c.ownIds.get(A.name);
  for (const e of E.filter(x => x.method === 'GET')) for (const p of e.params.filter(x => x.in === 'query' && /^(limit|per_?page|page_?size|size|count|max|top|take|first)$/i.test(x.name))) {
    const pv = pathValues(e, A, own, meId); if (e.params.some(x => x.in === 'path') && !pv) continue;
    const max = typeof p.schema?.maximum === 'number' ? p.schema.maximum : 1000;
    c.test('Page size limit', `Asks ${e.id} for ${p.name}=100000 (documented maximum ${p.schema?.maximum ?? 'none'}); it must be capped or refused, and never return other users' data`, e.id);
    const r = await c.send(buildRequest(e, c.targetUrl, { pathValues: pv, query: { [p.name]: '100000' } }), A); if (!ok2xx(r.result)) continue;
    const arr = firstArray(parse(r.result.body)) ?? [];
    const foreign = meId ? arr.filter((x: any) => x && typeof x === 'object' && ['owner', 'ownerId', 'owner_id', 'userId', 'user_id', 'customerId'].some(k => k in x && x[k] != null && String(x[k]) !== meId)).length : 0;
    if (foreign) c.add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: r.evidence.request.url, message: `${e.id} with a large ${p.name} returns ${foreign} records that belong to OTHER users`, evidence: [r.evidence] });
    else if (arr.length > max) c.add({ type: 'api-validation', severity: 'major', endpoint: e.id, url: r.evidence.request.url, message: `${e.id} ignores its ${p.name} maximum (${max}): returned ${arr.length} items`, evidence: [r.evidence] });
  }
  // ---------- user enumeration on login ----------
  for (const e of E.filter(x => x.method === 'POST' && c.loginLike.test(x.path) && x.body?.schema?.properties)) {
    const props = Object.keys(e.body!.schema!.properties); const uk = props.find(k => /^(username|user|email|login|user_?name|phone)$/i.test(k)); const pk = props.find(k => /pass/i.test(k));
    const known = c.knownUsernames[0]; if (!uk || !pk || !known) continue;
    c.test('User enumeration', `Logs in to ${e.path} with a real user + wrong password, then an unknown user + wrong password; both answers must be identical`, e.id);
    const a = await c.send(buildRequest(e, c.targetUrl, { body: { [uk]: known, [pk]: `${TEST_MARK}-wrong` } }));
    const b = await c.send(buildRequest(e, c.targetUrl, { body: { [uk]: `tp-nobody-${Date.now()}@example.invalid`, [pk]: `${TEST_MARK}-wrong` } }));
    if (a.result.ok && b.result.ok && (a.result.status !== b.result.status || norm(a.result.body) !== norm(b.result.body)))
      c.add({ type: 'api-auth', severity: 'major', endpoint: e.id, url: a.evidence.request.url, message: `User enumeration: ${e.path} answers differently for an existing user than for an unknown one, so attackers can find valid accounts`, evidence: [a.evidence, b.evidence] });
  }
  // ---------- reflected script in HTML responses (error pages) ----------
  let x = 0;
  for (const e of E.filter(y => y.method === 'GET')) for (const p of e.params.filter(y => y.in === 'path' || y.in === 'query')) {
    if (x++ >= 20) break; const mark = `tp${Date.now() % 1000}<i>x"'`;
    const pv = pathValues(e, A, own, meId); if (p.in === 'query' && e.params.some(y => y.in === 'path') && !pv) continue;
    const req = buildRequest(e, c.targetUrl, p.in === 'path' ? { pathValues: { ...pv, [p.name]: mark } } : { pathValues: pv, query: { [p.name]: mark } });
    c.test('Reflected script (XSS)', `Puts HTML in "${p.name}" of ${e.id} and asks for an HTML page; it must come back escaped`, e.id);
    const r = await c.send(req, A, { accept: 'text/html' });
    if (r.result.ok && /html/i.test(r.result.headers['content-type'] ?? '') && r.result.body.includes(mark))
      c.add({ type: 'api-injection', severity: 'major', endpoint: e.id, url: r.evidence.request.url, message: `${e.id}: HTML in "${p.name}" is echoed back unescaped in an HTML page (reflected XSS)`, evidence: [r.evidence] });
  }
}
