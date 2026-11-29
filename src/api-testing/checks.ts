/**
 * API checks (SCOPE-2B steps 3-6). All requests go through ApiClient (host rules, read-only policy, budget, pace, SSRF).
 *  passive  (always):           contract/schema, error leakage, sensitive fields, headers/CORS, speed
 *  active   (verified + aggressive): authorisation attacks (no login, other user's objects, admin endpoints),
 *                               fuzzing/tampering (types, boundaries, injection signatures, mass assignment)
 *  rate-limit probe (opt-in, active): capped burst against login-like endpoints
 * Findings carry redacted evidence. We detect and report; we never exploit further.
 */
import type { ApiModel, Endpoint } from './spec.js';
import { buildRequest, exampleFromSchema, TEST_MARK } from './examples.js';
import { ApiClient, type Identity, type ApiResponse, type Evidence } from './client.js';
import { validate } from './validate.js';
import { discover, pathValues as ownedPathValues, queryValues, fillBodyIds, deepActive, type DeepCtx } from './deep.js';

export type ApiSeverity = 'critical' | 'major' | 'minor' | 'info';
export interface ApiFinding { type: string; severity: ApiSeverity; endpoint: string; url?: string; message: string; evidence: Evidence[]; }
export interface ApiTestOptions {
  model: ApiModel; client: ApiClient; targetUrl: string; identities: Identity[];
  mode: 'read-only' | 'active'; rateLimitProbe?: boolean; slowMs?: number;
  /** usernames of login identities (for the user-enumeration check) */ knownUsernames?: string[];
}
/** One named test in the report: what it did, the requests it sent (max 3 kept) and the issues it raised. */
export interface ApiTestCase { name: string; what: string; endpoint: string; count: number; requests: Evidence[]; findings: Array<{ severity: ApiSeverity; type: string; message: string }>; }
export interface ApiTestResult { tests: ApiTestCase[]; findings: ApiFinding[]; endpointsTested: number; requestsSent: number; blocked: Record<string, number>; latency: Record<string, number>; }

const LEAKS: Array<[RegExp, string]> = [
  [/SQL syntax|SQLSTATE|ORA-\d{5}|PG::|psycopg2|sqlite3?\.|syntax error at or near|unterminated quoted string|ODBC|MySQL server version/i, 'a database error (possible SQL injection)'],
  [/\bat (?:[\w.<>$]+ \()?[\w/\\.-]+\.(js|ts|mjs|cjs):\d+:\d+|Traceback \(most recent call last\)|\bat [\w.$]+\([\w]+\.java:\d+\)|Exception in thread|System\.[\w.]+Exception/, 'a stack trace'],
  [/\bSELECT\s+[\w*.,\s]{1,80}\s+FROM\s+[\w."`]+|\bINSERT\s+INTO\s+[\w."`]+|\bUPDATE\s+[\w."`]+\s+SET\b|\bDELETE\s+FROM\s+[\w."`]+/i, 'a database query'],
  [/(\/srv\/|\/var\/www\/|\/home\/\w+\/|\/usr\/src\/app|[A-Z]:\\\\(Users|inetpub|Program Files))/, 'internal file paths'],
];
/** Secret VALUES (whatever the field is called): reported as critical. */
const SECRETS: Array<[RegExp, string]> = [
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'<>]{1,64}:[^\s@/"'<>]{1,128}@[^\s"'<>]+/i, 'a connection string with a password'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\b(sk|rk)_live_[0-9A-Za-z]{8,}/, 'a live payment API key'],
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, 'a private key'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bxox[abpr]-[A-Za-z0-9-]{10,}/, 'an access token (GitHub/Slack)'],
];
const secretLeaks = (e: Endpoint, r: ApiResponse, ev: Evidence, add: (f: ApiFinding) => void) => {
  const hv = Object.entries(r.headers ?? {}).filter(([k]) => !/^(set-cookie|authorization|location)$/i.test(k)).map(([k, v]) => `${k}: ${v}`).join('\n');
  for (const [re, what] of SECRETS) if (re.test(hv)) add({ type: 'api-sensitive-data', severity: 'critical', endpoint: '*', url: ev.request.url, message: `A response HEADER contains ${what}`, evidence: [ev] });
  for (const [re, what] of SECRETS) if (re.test(r.body)) add({ type: 'api-sensitive-data', severity: 'critical', endpoint: e.id, url: ev.request.url, message: `${e.id} response contains ${what}`, evidence: [ev] });
};
const SENSITIVE_KEYS = /^(password|passwd|pwd|password_?hash|hash|secret|client_?secret|api_?key|private_?key|access_?token|refresh_?token|session_?id|ssn|credit_?card|card_?number|cvv)$/i;
const PRIVILEGED = /\/(admin|internal|manage|management|staff|superuser|root)(\/|$)/i;
const LOGIN_LIKE = /\/(login|signin|sign-in|auth|token|otp|verify|password|reset)(\/|$)/i;
const OWN = /\/(me|self|profile|current|account|whoami)$/i;

const parse = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
const isJson = (r: ApiResponse) => /json/i.test(r.headers['content-type'] ?? '');
const ok2xx = (r: any): r is ApiResponse => r?.ok === true && r.status >= 200 && r.status < 300;

export async function runApiTests(o: ApiTestOptions): Promise<ApiTestResult> {
  const findings: ApiFinding[] = []; const blocked: Record<string, number> = {}; const latency: Record<string, number> = {};
  const seen = new Set<string>();
  const tests: ApiTestCase[] = []; let cur: ApiTestCase | undefined;
  const test = (name: string, what: string, endpoint: string) => { cur = { name, what, endpoint, count: 0, requests: [], findings: [] }; if (tests.length < 2000) tests.push(cur); };
  const add = (f: ApiFinding) => {
    if (cur && !cur.findings.some(x => x.message === f.message)) cur.findings.push({ severity: f.severity, type: f.type, message: f.message });
    const k = `${f.type}|${f.endpoint}|${f.message.slice(0, 80)}`; if (!seen.has(k)) { seen.add(k); findings.push(f); } };
  const users = o.identities.filter(i => i.kind !== 'none' && !/admin/i.test(i.name));
  const A = users[0] ?? o.identities.find(i => i.kind !== 'none');
  const B = users[1];
  const send = async (req: ReturnType<typeof buildRequest>, id?: Identity, extraHeaders: Record<string, string> = {}) => {
    const r = await o.client.send({ ...req, headers: { ...req.headers, ...extraHeaders } }, id);
    if (cur) { cur.count++; if (cur.requests.length < 3) cur.requests.push(r.evidence); else cur.requests[2] = r.evidence; }
    if (!r.result.ok) blocked[r.result.reason] = (blocked[r.result.reason] ?? 0) + 1;
    return r;
  };
  const idFor = (e: Endpoint) => e.requiresAuth === false ? undefined : A;

  // Each identity's own object id (from /me-like endpoints), used for ownership tests.
  const ownIds = new Map<string, string>();
  const profiles = new Map<string, Record<string, unknown>>();   // each identity's own profile (from /me)
  const meEndpoint = o.model.endpoints.find(e => e.method === 'GET' && !e.params.some(p => p.in === 'path') && OWN.test(e.path));
  if (meEndpoint) for (const id of users) {
    test('Identity setup', `Reads ${id.name}'s own profile (${meEndpoint.id}) to learn which objects belong to them`, meEndpoint.id);
    const { result } = await send(buildRequest(meEndpoint, o.targetUrl), id);
    const b = ok2xx(result) ? parse(result.body) : undefined;
    if (b && (typeof b.id === 'number' || typeof b.id === 'string')) { ownIds.set(id.name, String(b.id)); profiles.set(id.name, b); }
  }
  // Round 32: learn each identity's own object ids from list endpoints; ids are then real, never guessed
  const ctx: DeepCtx = { model: o.model, targetUrl: o.targetUrl, send, add, test, users, ownIds, knownUsernames: o.knownUsernames ?? [], loginLike: LOGIN_LIKE,
    already: (endpoint, re) => findings.some(f => f.endpoint === endpoint && re.test(f.message)) };
  const owned = await discover(ctx);
  const pathValuesFor = (e: Endpoint, who?: Identity) => {
    const deep = ownedPathValues(e, who, owned, who && ownIds.get(who.name)); if (deep) return deep;
    const own = who && ownIds.get(who.name); if (!own) return undefined;
    const p = e.params.filter(x => x.in === 'path'); return p.length === 1 ? { [p[0].name]: own } : undefined;
  };

  // ---------- passive: one safe request per GET endpoint ----------
  const gets = o.model.endpoints.filter(e => e.method === 'GET');
  for (const e of gets) {
    const who = idFor(e);
    const req = buildRequest(e, o.targetUrl, { pathValues: pathValuesFor(e, who), query: queryValues(e, who, owned) });
    test('Contract & security headers', `Calls ${e.id} as ${who?.name ?? 'no login'} from a foreign website; checks status, schema and fields match the spec, no sensitive data or error leaks, security headers and CORS`, e.id);
    const { result, evidence } = await send(req, who, { origin: 'https://evil.example' });
    if (!result.ok) continue;
    latency[e.id] = result.ms;
    passiveChecks(e, result, evidence, add, o.slowMs ?? 2000);
  }

  if (o.mode === 'active') {
    // ---------- authorisation attacks ----------
    for (const e of gets) {
      if (e.requiresAuth === false || !A) continue;
      const pv = pathValuesFor(e, A);
      if (e.params.some(p => p.in === 'path') && !pv) continue;     // don't guess other people's ids
      test('Authorised access', `Calls ${e.id} as ${A.name}; it should work normally (2xx)`, e.id);
      const base = await send(buildRequest(e, o.targetUrl, { pathValues: pv }), A);
      if (!ok2xx(base.result)) continue;
      test('Authentication required', `Calls ${e.id} with NO login${e.requiresAuth ? '; the spec says it needs authentication, so it must be refused (401/403)' : '; checks no private data comes back'}`, e.id);
      const anon = await send(buildRequest(e, o.targetUrl, { pathValues: pv }));
      if (ok2xx(anon.result) && anon.result.body.trim() && anon.result.body.trim() !== '[]' && anon.result.body.trim() !== '{}')
        add({ type: 'api-authz', severity: e.requiresAuth ? 'critical' : 'major', endpoint: e.id, url: base.evidence.request.url,
          message: `${e.id} returns data WITHOUT logging in${e.requiresAuth ? ' (the spec says it requires authentication)' : ''}`, evidence: [anon.evidence] });
      if (B && pv) {
        test('Cross-user access (BOLA)', `User ${B.name} asks ${e.id} for ${A.name}'s object; it must be refused`, e.id);
        const other = await send(buildRequest(e, o.targetUrl, { pathValues: pv }), B);
        // only when B receives data that identifies A personally (public objects look the same to everyone)
        if (ok2xx(other.result) && sameData(base.result.body, other.result.body) && belongsTo(other.result.body, profiles.get(A.name), ownIds.get(A.name)))
          add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: base.evidence.request.url,
            message: `Broken object-level authorisation: ${B.name} can read ${A.name}'s ${e.path} (another user's data)`, evidence: [base.evidence, other.evidence] });
      }
      if (PRIVILEGED.test(e.path)) { test('Admin access control', `Normal user ${A.name} calls the admin endpoint ${e.path}; it must be refused (403)`, e.id); cur!.requests.push(base.evidence); }
      if (PRIVILEGED.test(e.path))
        add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: base.evidence.request.url,
          message: `Broken function-level authorisation: normal user ${A.name} can use the admin endpoint ${e.path}`, evidence: [base.evidence] });
    }

    // ---------- fuzzing / tampering ----------
    const PAYLOADS: Array<[string, string]> = [["'", 'quote'], ['"', 'double quote'], ['{{7*7}}${7*7}<%= 7*7 %>', 'template expression'], ['-1', 'negative'], ['0', 'zero'],
      ['9007199254740993', 'huge number'], ['x'.repeat(5000), 'very long'], ['abc', 'wrong type']];
    for (const e of o.model.endpoints) {
      if (e.method !== 'GET' || LOGIN_LIKE.test(e.path)) continue;
      const who = idFor(e);
      const params = e.params.filter(p => p.in === 'query' || p.in === 'path').slice(0, 5);
      for (const p of params) for (const [payload, label] of PAYLOADS) {
        test(`Bad input: ${label}`, `Sends a ${label} value (${payload.length > 30 ? payload.length + ' characters' : payload}) in "${p.name}" of ${e.id}; expects a clean 4xx, never a crash, database error or stack trace`, e.id);
        const req = buildRequest(e, o.targetUrl, p.in === 'path' ? { pathValues: { ...pathValuesFor(e, who), [p.name]: payload } } : { pathValues: pathValuesFor(e, who), query: { [p.name]: payload } });
        const { result, evidence } = await send(req, who);
        if (!result.ok) continue;
        fuzzSignals(e, p.name, label, payload, result, evidence, add);
      }
    }
    // mass assignment: privileged fields added to an update of the user's OWN object
    for (const e of o.model.endpoints) {
      if (!['PATCH', 'PUT'].includes(e.method) || !A) continue;
      const pv = pathValuesFor(e, A); if (e.params.some(p => p.in === 'path') && !pv) continue;
      const bodyExample = (e.body?.example ?? exampleFromSchema(e.body?.schema) ?? {}) as Record<string, unknown>;
      const PRIV = { role: 'admin', isAdmin: true, is_admin: true, admin: true };
      const body = { ...(typeof bodyExample === 'object' && bodyExample ? bodyExample : {}), ...PRIV, profile: { isAdmin: true, role: 'admin' }, settings: { isAdmin: true, role: 'admin' }, permissions: { admin: true } };
      const mtwin = o.model.endpoints.find(x => x.method === 'GET' && x.path === e.path);
      const msnap = mtwin ? await send(buildRequest(mtwin, o.targetUrl, { pathValues: pv }), A) : undefined;
      const morig = msnap && ok2xx(msnap.result) ? parse(msnap.result.body) : undefined;
      test('Mass assignment', `As ${A.name}, updates their own object with ${e.id} plus privileged fields (role=admin, isAdmin=true); these must be ignored or rejected`, e.id);
      const { result, evidence } = await send(buildRequest(e, o.targetUrl, { pathValues: pv, body }), A);
      const b = ok2xx(result) ? parse(result.body) : undefined;
      if (ok2xx(result) && morig && typeof morig === 'object') { const back: Record<string, unknown> = {};
        for (const k of Object.keys((e.body?.schema?.properties ?? {}) as object)) if (k in morig) back[k] = (morig as any)[k];
        if (Object.keys(back).length) await send(buildRequest(e, o.targetUrl, { pathValues: pv, body: back }), A); }
      if (b && privileged(b)) { await send(buildRequest(e, o.targetUrl, { pathValues: pv, body: { role: 'user', isAdmin: false, is_admin: false, admin: false, profile: { isAdmin: false, role: 'user' }, settings: { isAdmin: false, role: 'user' }, permissions: { admin: false } } }), A); }
      if (b && privileged(b))
        add({ type: 'api-mass-assignment', severity: 'critical', endpoint: e.id, url: evidence.request.url,
          message: `Mass assignment: ${e.id} accepted a privileged field (role/isAdmin) sent by a normal user. Test data was changed on ${A.name}'s own account: reset it.`, evidence: [evidence] });
    }

    await deepActive(ctx, owned);

    // ---------- write endpoints (round 31): bad bodies, schema violations, injection, writes without login ----------
    const created: Array<{ e: Endpoint; id: string }> = [];
    const idOf = (r: ApiResponse) => { const b = parse(r.body); const v = b && typeof b === 'object' ? (b.id ?? b._id ?? b.uuid) : undefined; return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined; };
    const keep = (e: Endpoint, r: ApiResponse) => { const id = idOf(r); if (e.method === 'POST' && id && created.length < 50) created.push({ e, id }); };
    for (const e of o.model.endpoints) {
      if (!['POST', 'PUT', 'PATCH'].includes(e.method) || LOGIN_LIKE.test(e.path) || !e.body || !/json/i.test(e.body.contentType)) continue;
      const who = idFor(e); const pv = pathValuesFor(e, who);
      if (e.params.some(p => p.in === 'path') && !pv) continue;
      const valid = fillBodyIds(e.body.example ?? exampleFromSchema(e.body.schema), e.body.schema, who, owned);
      // the tests below may change a REAL object (PATCH/PUT): remember it and put it back afterwards
      const twin = ['PATCH', 'PUT'].includes(e.method) ? o.model.endpoints.find(x => x.method === 'GET' && x.path === e.path) : undefined;
      const snap = twin ? await send(buildRequest(twin, o.targetUrl, { pathValues: pv }), who) : undefined;
      const original = snap && ok2xx(snap.result) ? parse(snap.result.body) : undefined;
      try {
      test('Broken request body', `Sends ${e.id} a body that is not valid JSON; expects a clean 400, never a crash or a stack trace`, e.id);
      const broken = { ...buildRequest(e, o.targetUrl, { pathValues: pv }), body: '{"broken": ' };
      const b1 = await send(broken, who); if (b1.result.ok) fuzzSignals(e, 'body', 'malformed JSON', '{', b1.result, b1.evidence, add);
      for (const [label, body] of invalidBodies(e.body.schema, valid)) {
        test(`Invalid input: ${label}`, `Sends ${e.id} with ${label}; the spec forbids it, so it must be rejected (4xx)`, e.id);
        const r = await send(buildRequest(e, o.targetUrl, { pathValues: pv, body }), who); if (!r.result.ok) continue;
        fuzzSignals(e, 'body', label, '', r.result, r.evidence, add);
        if (ok2xx(r.result)) { keep(e, r.result); add({ type: 'api-validation', severity: 'major', endpoint: e.id, url: r.evidence.request.url, message: `${e.id} accepted invalid data (${label}); it should reply 400`, evidence: [r.evidence] }); }
      }
      const strs = Object.entries((e.body.schema?.properties ?? {}) as Record<string, any>).filter(([, v]) => v?.type === 'string').slice(0, 3);
      for (const [k] of strs) for (const [payload, label] of [["' OR '1'='1' --", 'SQL injection'], ['{{7*7}}${7*7}<%= 7*7 %>', 'template expression'], ['"><script>alert(1)</script>', 'HTML/script']] as Array<[string, string]>) {
        test(`Injection: ${label}`, `Sends a ${label} value in "${k}" of ${e.id}; expects it rejected or stored as plain text, never a crash, database error or evaluation`, e.id);
        const r = await send(buildRequest(e, o.targetUrl, { pathValues: pv, body: { ...(valid && typeof valid === 'object' ? valid : {}), [k]: payload } }), who); if (!r.result.ok) continue;
        fuzzSignals(e, k, label, payload, r.result, r.evidence, add); if (ok2xx(r.result)) keep(e, r.result);
      }
      if (e.requiresAuth && who) {
        test('Authentication required', `Calls ${e.id} with NO login; the spec says it needs authentication, so it must be refused (401/403)`, e.id);
        const r = await send(buildRequest(e, o.targetUrl, { pathValues: pv, body: valid }));
        if (ok2xx(r.result)) { keep(e, r.result); add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: r.evidence.request.url, message: `${e.id} changes data WITHOUT logging in (the spec says it requires authentication)`, evidence: [r.evidence] }); }
      }
      } finally {
        if (original && typeof original === 'object') { const back: Record<string, unknown> = {};
          for (const k of Object.keys((e.body.schema?.properties ?? {}) as object)) if (k in original) back[k] = (original as any)[k];
          if (Object.keys(back).length) { test('Clean-up', `Puts ${e.id}'s original values back after the tests above`, e.id); await send(buildRequest(e, o.targetUrl, { pathValues: pv, body: back }), who); } }
      }
      if (e.method === 'POST') { test('Create (valid)', `As ${who?.name ?? 'no login'}, creates a test object with ${e.id} (used for the delete tests, then removed)`, e.id);
        const r = await send(buildRequest(e, o.targetUrl, { pathValues: pv, body: valid }), who); if (r.result.ok) { passiveChecks(e, r.result, r.evidence, add, o.slowMs ?? 2000); if (ok2xx(r.result)) keep(e, r.result); } }
    }
    // DELETE: only objects this run created itself (never guessed ids); the client refuses DELETE unless allowDelete
    const dels = o.model.endpoints.filter(e => e.method === 'DELETE' && e.params.filter(p => p.in === 'path').length === 1);
    const removed = new Set<string>();
    for (const e of dels) {
      const pname = e.params.find(p => p.in === 'path')!.name;
      const mine = created.find(c => !removed.has(c.id) && e.path.startsWith(c.e.path.replace(/\/+$/, '') + '/{'));
      if (!mine || e.requiresAuth === false || !A) continue;
      test('Authentication required (delete)', `Deletes this run's own test object with ${e.id} and NO login; it must be refused (401/403)`, e.id);
      const r = await send(buildRequest(e, o.targetUrl, { pathValues: { [pname]: mine.id } }));
      if (ok2xx(r.result)) { removed.add(mine.id); add({ type: 'api-authz', severity: 'critical', endpoint: e.id, url: r.evidence.request.url, message: `${e.id} deletes data WITHOUT logging in`, evidence: [r.evidence] }); }
    }
    // clean-up: remove what this run created (best effort, only when deleting is allowed)
    for (const c of created) { if (removed.has(c.id)) continue; const e = dels.find(d => d.path.startsWith(c.e.path.replace(/\/+$/, '') + '/{')); if (!e) continue;
      test('Clean-up', `Deletes a test object this run created (${c.e.id})`, e.id); await send(buildRequest(e, o.targetUrl, { pathValues: { [e.params.find(p => p.in === 'path')!.name]: c.id } }), A); }

    // ---------- rate-limit probe (opt-in) ----------
    if (o.rateLimitProbe) for (const e of o.model.endpoints.filter(x => x.method === 'POST' && LOGIN_LIKE.test(x.path)).slice(0, 3)) {
      const ex = (e.body?.example ?? exampleFromSchema(e.body?.schema) ?? {}) as Record<string, unknown>;
      test('Login rate limit', `Sends up to 30 wrong-password logins to ${e.path}; the API should slow down or lock out (429)`, e.id);
      let limited = false; let n = 0; let last: Evidence | undefined;
      for (; n < 30 && !limited; n++) {
        const body = { ...ex, password: `${TEST_MARK}-wrong-${n}` };
        const { result, evidence } = await send(buildRequest(e, o.targetUrl, { body }));
        last = evidence;
        if (!result.ok) break;
        if (result.status === 429 || result.status === 423 || result.headers['retry-after'] || /too many|locked|try again later/i.test(result.body)) limited = true;
      }
      if (!limited && n >= 30) add({ type: 'api-rate-limit', severity: 'major', endpoint: e.id, url: last?.request.url,
        message: `No rate limiting: ${n} failed attempts on ${e.path} were all accepted without slowing down or locking (brute force / credential stuffing risk)`, evidence: last ? [last] : [] });
    }
  }

  cur = undefined;
  const ms = Object.values(latency).sort((a, b) => a - b);
  if (ms.length) add({ type: 'api-performance', severity: 'info', endpoint: '*', message: `Response times over ${ms.length} endpoints: median ${ms[Math.floor(ms.length / 2)]} ms, p95 ${ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))]} ms`, evidence: [] });
  return { tests, findings, endpointsTested: o.model.endpoints.length, requestsSent: o.client.sent, blocked, latency };
}

function passiveChecks(e: Endpoint, r: ApiResponse, ev: Evidence, add: (f: ApiFinding) => void, slowMs: number) {
  const url = ev.request.url; secretLeaks(e, r, ev, add);
  for (const [re, what] of LEAKS) if (re.test(r.body)) add({ type: 'api-error-leak', severity: 'major', endpoint: e.id, url, message: `${e.id} response leaks ${what}`, evidence: [ev] });
  if (r.status >= 500) add({ type: 'api-server-error', severity: 'major', endpoint: e.id, url, message: `${e.id} returned ${r.status} for a valid request`, evidence: [ev] });
  const documented = Object.keys(e.responses);
  if (documented.length && !documented.includes(String(r.status)) && !documented.includes('default') && !documented.includes(`${String(r.status)[0]}XX`) && r.status < 500)
    add({ type: 'api-contract', severity: 'minor', endpoint: e.id, url, message: `${e.id} returned ${r.status}, which the spec doesn't document (${documented.join(', ')})`, evidence: [ev] });
  const spec = e.responses[String(r.status)];
  const body = isJson(r) ? parse(r.body) : undefined;
  if (spec?.schema && body !== undefined && !r.truncated) {
    const problems = validate(body, spec.schema, 5);
    if (problems.length) add({ type: 'api-contract', severity: 'major', endpoint: e.id, url, message: `${e.id} response doesn't match the spec: ${problems.map(p => `${p.path} ${p.message}`).join('; ')}`, evidence: [ev] });
  }
  if (spec?.contentType && /json/i.test(spec.contentType) && r.body && !isJson(r)) add({ type: 'api-contract', severity: 'minor', endpoint: e.id, url, message: `${e.id} should return JSON but returned ${r.headers['content-type'] ?? 'no content type'}`, evidence: [ev] });
  const leaked = sensitiveKeys(body);
  if (leaked.length) add({ type: 'api-sensitive-data', severity: 'critical', endpoint: e.id, url, message: `${e.id} exposes sensitive fields: ${leaked.slice(0, 5).join(', ')}`, evidence: [ev] });
  const acao = r.headers['access-control-allow-origin'];
  const creds = /true/i.test(r.headers['access-control-allow-credentials'] ?? '');
  // API-wide settings: reported once (first endpoint as evidence), not once per endpoint
  if (acao === 'https://evil.example' && creds) add({ type: 'api-cors', severity: 'critical', endpoint: '*', url, message: "CORS: the API lets ANY website read responses with the user's cookies (it reflects the Origin and allows credentials)", evidence: [ev] });
  else if (acao === 'https://evil.example') add({ type: 'api-cors', severity: 'minor', endpoint: '*', url, message: 'CORS: the API reflects any Origin', evidence: [ev] });
  if (isJson(r) && !/nosniff/i.test(r.headers['x-content-type-options'] ?? '')) add({ type: 'api-headers', severity: 'minor', endpoint: '*', url, message: 'API responses are missing "X-Content-Type-Options: nosniff"', evidence: [ev] });
  const srv = r.headers['server'] ?? ''; const ver = [/\/\d/.test(srv) ? `Server: ${srv}` : '', r.headers['x-aspnet-version'] ? `X-AspNet-Version: ${r.headers['x-aspnet-version']}` : '', r.headers['x-aspnetmvc-version'] ? `X-AspNetMvc-Version: ${r.headers['x-aspnetmvc-version']}` : ''].filter(Boolean);
  if (ver.length) add({ type: 'api-headers', severity: 'minor', endpoint: '*', url, message: `The API reveals exact software versions (${ver.join('; ').slice(0, 120)}), which tells attackers which known holes to try`, evidence: [ev] });
  if (r.headers['x-powered-by']) add({ type: 'api-headers', severity: 'info', endpoint: '*', url, message: `The API reveals its framework (X-Powered-By: ${String(r.headers['x-powered-by']).slice(0, 50)})`, evidence: [ev] });
  if (r.ms > slowMs) add({ type: 'api-performance', severity: 'minor', endpoint: e.id, url, message: `${e.id} took ${r.ms} ms`, evidence: [ev] });
}

const fuzzSeen = new WeakMap<Function, Set<string>>();
function fuzzSignals(e: Endpoint, param: string, label: string, payload: string, r: ApiResponse, ev: Evidence, add: (f: ApiFinding) => void) {
  const url = ev.request.url; secretLeaks(e, r, ev, add);
  for (const [re, what] of LEAKS) if (re.test(r.body)) { const k = `${e.id}|${param}|${what}`; const seen = fuzzSeen.get(add) ?? new Set<string>(); fuzzSeen.set(add, seen); if (seen.has(k)) continue; seen.add(k);
    add({ type: 'api-injection', severity: /database/.test(what) ? 'critical' : 'major', endpoint: e.id, url, message: `${e.id}: a ${label} in "${param}" made the API leak ${what}`, evidence: [ev] }); }
  if (r.status >= 500) add({ type: 'api-server-error', severity: 'major', endpoint: e.id, url, message: `${e.id} crashes (${r.status}) when "${param}" is a ${label} value; it should reject bad input with a 4xx`, evidence: [ev] });
  if (payload.includes('7*7') && /\b49\b/.test(r.body) && !r.body.includes('7*7')) add({ type: 'api-injection', severity: 'critical', endpoint: e.id, url,
    message: `${e.id}: a template expression in "${param}" was EVALUATED by the server (7*7 -> 49): possible server-side template injection`, evidence: [ev] });
}

function sensitiveKeys(v: unknown, depth = 0, out: string[] = []): string[] {
  if (!v || typeof v !== 'object' || depth > 6 || out.length > 10) return out;
  if (Array.isArray(v)) { v.slice(0, 20).forEach(x => sensitiveKeys(x, depth + 1, out)); return out; }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (SENSITIVE_KEYS.test(k) && x !== null && x !== '') out.push(k); sensitiveKeys(x, depth + 1, out); }
  return out;
}
/** Same data = same JSON (ignoring key order), or the same identifying fields. */
function sameData(a: string, b: string) {
  const x = parse(a), y = parse(b);
  if (x === undefined || y === undefined) return a === b && a.length > 0;
  const norm = (v: any): any => Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, norm(v[k])])) : v;
  if (JSON.stringify(norm(x)) === JSON.stringify(norm(y))) return true;
  return !!(x && y && typeof x === 'object' && x.id !== undefined && x.id === y.id && (x.email === undefined || x.email === y.email));
}

/** Does this response contain the user's identifying data (their email, or their id in an owner/user field or as the object's id)? */
function belongsTo(body: string, profile: Record<string, unknown> | undefined, ownId: string | undefined): boolean {
  const v = parse(body); if (!v || typeof v !== 'object' || !ownId) return false;
  const email = typeof profile?.email === 'string' ? profile.email : undefined;
  const hit = (o: any): boolean => !!o && typeof o === 'object' && (
    (email !== undefined && Object.values(o).some(x => x === email)) ||
    ['userId', 'user_id', 'ownerId', 'owner_id', 'accountId', 'account_id', 'customerId'].some(k => String(o[k]) === ownId) ||
    (email !== undefined && String(o.id) === ownId && 'email' in o));
  return Array.isArray(v) ? v.slice(0, 50).some(hit) : hit(v);
}

/** Bodies that break the spec's own rules: missing required field, below minimum, too long, wrong type (at most 6). */
export function invalidBodies(schema: any, valid: unknown): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = []; if (!schema || schema.type !== 'object' || !valid || typeof valid !== 'object') return out;
  const base = valid as Record<string, unknown>; const props = (schema.properties ?? {}) as Record<string, any>;
  for (const k of (Array.isArray(schema.required) ? schema.required : []).slice(0, 2)) { const b = { ...base }; delete b[k]; out.push([`required field "${k}" missing`, b]); }
  for (const [k, v] of Object.entries(props)) {
    if (out.length >= 6) break;
    if ((v?.type === 'number' || v?.type === 'integer') && typeof v.minimum === 'number') out.push([`"${k}" below its minimum (${v.minimum - 1})`, { ...base, [k]: v.minimum - 1 }]);
    if (v?.type === 'string' && typeof v.maxLength === 'number' && v.maxLength < 100_000) out.push([`"${k}" longer than ${v.maxLength} characters`, { ...base, [k]: TEST_MARK + 'x'.repeat(v.maxLength + 1) }]);
    if (v?.type === 'number' || v?.type === 'integer') out.push([`"${k}" of the wrong type (text)`, { ...base, [k]: 'not-a-number' }]);
  }
  return out.slice(0, 6);
}

/** any isAdmin/admin === true or role === 'admin' anywhere in the object (nested profiles/settings too) */
function privileged(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== 'object' || depth > 4) return false; const o = v as Record<string, unknown>;
  if (o.role === 'admin' || o.isAdmin === true || o.is_admin === true || o.admin === true) return true;
  return Object.values(o).some(x => privileged(x, depth + 1));
}
