/**
 * API inventory: OpenAPI 3.x, Swagger 2.0, Postman v2.1 collections and crawler traffic -> one endpoint model.
 *
 * Specs are UNTRUSTED input (customers upload them; they may be hostile):
 *  - at most 5 MB; YAML aliases limited (no "billion laughs"); nesting depth limited (no stack overflow);
 *    at most 200,000 nodes and 2,000 endpoints
 *  - "__proto__" / "constructor" / "prototype" keys dropped (no prototype pollution)
 *  - only LOCAL $refs ("#/...") are resolved; remote ones (http:, file:, other files) are NEVER fetched
 *  - $ref cycles and over-deep schemas are cut off
 *  - nothing from a spec is ever executed (schema "pattern"s are kept as data only)
 *  - server URLs from the spec are kept as untrusted hints; the request engine decides which hosts may be called
 */
import { parse as parseYaml } from 'yaml';

export type ParamIn = 'path' | 'query' | 'header' | 'cookie';
export type Schema = Record<string, any>;
export interface Param { name: string; in: ParamIn; required: boolean; schema?: Schema; example?: unknown; }
export interface Endpoint {
  id: string;                         // "GET /users/{id}"
  method: string;                     // upper case
  path: string;                       // template, always starts with "/"
  params: Param[];
  body?: { contentType: string; schema?: Schema; example?: unknown };
  responses: Record<string, { contentType?: string; schema?: Schema }>;
  requiresAuth: boolean | null;       // null = unknown (spec doesn't say)
  summary?: string;
  examplePath?: string;               // a concrete path seen in traffic / Postman (/users/42)
}
export interface ApiModel { format: 'openapi3' | 'swagger2' | 'postman' | 'traffic'; title: string; serverHints: string[]; endpoints: Endpoint[]; warnings: string[]; }
export class SpecError extends Error {}

export const LIMITS = { lines: 300_000, anchors: 1000, bytes: 5 * 1024 * 1024, depth: 64, nodes: 200_000, endpoints: 2000, params: 100, aliases: 50, refDepth: 24, resolvedNodes: 300_000 };
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Parses JSON or YAML text into a plain, size-checked, pollution-free value. */
export function parseDocument(input: string | Buffer): any {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  if (Buffer.byteLength(text) > LIMITS.bytes) throw new SpecError(`Spec is larger than ${LIMITS.bytes / 1024 / 1024} MB`);
  if (!text.trim()) throw new SpecError('Spec is empty');
  let raw: unknown;
  try {
    if (!/^\s*[{[]/.test(text)) {
      // Cheap pre-checks before the YAML parser runs (round 13: big YAML specs used to take minutes).
      if (text.split('\n', LIMITS.lines + 1).length > LIMITS.lines) throw new SpecError(`YAML spec has more than ${LIMITS.lines} lines`);
      if ((text.match(/(?:^|[\s\[{,:-])&[^\s,\]}]+/g)?.length ?? 0) > LIMITS.anchors) throw new SpecError(`YAML spec has more than ${LIMITS.anchors} anchors`);
    }
    // uniqueKeys:false -> linear time (the library's duplicate-key check is quadratic); the last duplicate key wins.
    raw = /^\s*[{[]/.test(text) ? JSON.parse(text) : parseYaml(text, { maxAliasCount: LIMITS.aliases, merge: false, prettyErrors: false, strict: true, uniqueKeys: false });
  } catch (e: any) {
    if (e instanceof RangeError) throw new SpecError('Spec is nested too deeply');
    throw new SpecError(`Spec is not valid JSON or YAML: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`);
  }
  return sanitize(raw);
}

/** Deep copy with limits: depth, node count, no dangerous keys. Iterative over depth via explicit checks. */
function sanitize(v: unknown): any {
  let nodes = 0;
  const walk = (x: unknown, depth: number): any => {
    if (++nodes > LIMITS.nodes) throw new SpecError(`Spec has more than ${LIMITS.nodes} elements`);
    if (depth > LIMITS.depth) throw new SpecError('Spec is nested too deeply');
    if (Array.isArray(x)) return x.map(y => walk(y, depth + 1));
    if (x && typeof x === 'object') {
      const out: Record<string, any> = {};
      for (const k of Object.keys(x)) if (!BAD_KEYS.has(k)) out[k] = walk((x as any)[k], depth + 1);
      return out;
    }
    if (typeof x === 'string' && x.length > 100_000) return x.slice(0, 100_000);
    return x;
  };
  return walk(v, 0);
}

/** Detects the format and builds the endpoint model. */
export function importSpec(input: string | Buffer): ApiModel {
  const doc = parseDocument(input);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new SpecError('Spec must be an object');
  if (typeof doc.openapi === 'string' && /^3\./.test(doc.openapi)) return fromOpenApi3(doc);
  if (doc.swagger === '2.0') return fromSwagger2(doc);
  if (doc.info && (typeof doc.info._postman_id === 'string' || /schema\.getpostman\.com/.test(String(doc.info.schema ?? '')))) return fromPostman(doc);
  throw new SpecError('Unrecognised format: expected OpenAPI 3.x, Swagger 2.0 or a Postman v2.1 collection');
}

// ---------- $ref resolution (local only) ----------
function makeResolver(doc: any, warnings: Set<string>) {
  const pointer = (ref: string) => {
    let cur: any = doc;
    for (const raw of ref.slice(2).split('/')) {
      const k = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (BAD_KEYS.has(k) || cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return undefined;
      cur = cur[k];
    }
    return cur;
  };
  // Global budget: refs that fan out (A uses B twice, B uses C twice...) would otherwise grow exponentially.
  let produced = 0;
  /** Returns a copy of v with local $refs inlined; cycles / too deep / over budget -> {} with a marker. */
  const resolve = (v: any, stack: string[] = [], depth = 0): any => {
    if (depth > LIMITS.refDepth) return { 'x-tp-truncated': true };
    if (++produced > LIMITS.resolvedNodes) { warnings.add('Spec references expand too much; some schemas were cut short'); return { 'x-tp-truncated': true }; }
    if (Array.isArray(v)) return v.map(x => resolve(x, stack, depth + 1));
    if (!v || typeof v !== 'object') return v;
    if (typeof v.$ref === 'string') {
      const ref = v.$ref;
      if (!ref.startsWith('#/')) { warnings.add(`External reference not followed (never fetched): ${ref.slice(0, 120)}`); return { 'x-tp-unresolved': ref.slice(0, 200) }; }
      if (stack.includes(ref)) return { 'x-tp-cycle': ref };
      const target = pointer(ref);
      if (target === undefined) { warnings.add(`Reference not found: ${ref.slice(0, 120)}`); return { 'x-tp-unresolved': ref.slice(0, 200) }; }
      return resolve(target, [...stack, ref], depth + 1);
    }
    const out: Record<string, any> = {};
    for (const k of Object.keys(v)) out[k] = resolve(v[k], stack, depth + 1);
    return out;
  };
  return resolve;
}

const normPath = (p: string) => {
  let s = String(p || '/').trim();
  if (!s.startsWith('/')) s = '/' + s;
  return s.replace(/\/{2,}/g, '/').slice(0, 1000);
};
const jsonType = (ct: string) => /json/i.test(ct);
function pickContent(content: any): { contentType: string; schema?: Schema; example?: unknown } | undefined {
  if (!content || typeof content !== 'object') return undefined;
  const types = Object.keys(content);
  const ct = types.find(jsonType) ?? types[0];
  if (!ct) return undefined;
  const c = content[ct] ?? {};
  const ex = c.example ?? (c.examples && typeof c.examples === 'object' ? Object.values(c.examples).map((e: any) => e?.value).find(x => x !== undefined) : undefined);
  return { contentType: ct.slice(0, 100), schema: c.schema, example: ex };
}
function pushEndpoint(list: Endpoint[], e: Endpoint, warnings: Set<string>) {
  if (list.length >= LIMITS.endpoints) { warnings.add(`Only the first ${LIMITS.endpoints} endpoints were imported`); return; }
  if (e.params.length > LIMITS.params) { e.params = e.params.slice(0, LIMITS.params); warnings.add(`${e.id}: only the first ${LIMITS.params} parameters kept`); }
  if (list.some(x => x.id === e.id)) return;
  list.push(e);
}
const paramIn = (x: unknown): ParamIn | null => (x === 'path' || x === 'query' || x === 'header' || x === 'cookie') ? x : null;

// ---------- OpenAPI 3 ----------
function fromOpenApi3(doc: any): ApiModel {
  const warnings = new Set<string>(); const resolve = makeResolver(doc, warnings);
  const endpoints: Endpoint[] = [];
  const rootSecurity = Array.isArray(doc.security) ? doc.security : undefined;
  for (const [path, itemRaw] of Object.entries<any>(doc.paths ?? {})) {
    const item = resolve(itemRaw);
    if (!item || typeof item !== 'object') continue;
    const shared: any[] = Array.isArray(item.parameters) ? item.parameters : [];
    for (const m of METHODS) {
      const op = item[m]; if (!op || typeof op !== 'object') continue;
      const params = new Map<string, Param>();
      for (const p of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        const where = paramIn(p?.in); if (!where || typeof p.name !== 'string') continue;
        params.set(`${where}:${p.name}`, { name: p.name.slice(0, 200), in: where, required: where === 'path' || !!p.required, schema: p.schema, example: p.example });
      }
      const body = op.requestBody ? pickContent(op.requestBody.content) : undefined;
      const responses: Endpoint['responses'] = {};
      for (const [code, r] of Object.entries<any>(op.responses ?? {})) { const c = pickContent(r?.content); responses[String(code)] = { contentType: c?.contentType, schema: c?.schema }; }
      const sec = Array.isArray(op.security) ? op.security : rootSecurity;
      const p2 = normPath(path);
      pushEndpoint(endpoints, { id: `${m.toUpperCase()} ${p2}`, method: m.toUpperCase(), path: p2, params: [...params.values()], body, responses,
        requiresAuth: sec === undefined ? null : sec.some((s: any) => s && Object.keys(s).length > 0), summary: typeof op.summary === 'string' ? op.summary.slice(0, 300) : undefined }, warnings);
    }
  }
  const serverHints = (Array.isArray(doc.servers) ? doc.servers : []).map((s: any) => String(s?.url ?? '')).filter(Boolean).slice(0, 20);
  if (!endpoints.length) warnings.add('No endpoints found in the spec');
  return { format: 'openapi3', title: String(doc.info?.title ?? 'API').slice(0, 200), serverHints, endpoints, warnings: [...warnings] };
}

// ---------- Swagger 2 ----------
function fromSwagger2(doc: any): ApiModel {
  const warnings = new Set<string>(); const resolve = makeResolver(doc, warnings);
  const endpoints: Endpoint[] = [];
  const basePath = typeof doc.basePath === 'string' ? doc.basePath.replace(/\/$/, '') : '';
  const rootSecurity = Array.isArray(doc.security) ? doc.security : undefined;
  const consumes: string[] = Array.isArray(doc.consumes) ? doc.consumes : ['application/json'];
  for (const [path, itemRaw] of Object.entries<any>(doc.paths ?? {})) {
    const item = resolve(itemRaw);
    if (!item || typeof item !== 'object') continue;
    const shared: any[] = Array.isArray(item.parameters) ? item.parameters : [];
    for (const m of METHODS) {
      const op = item[m]; if (!op || typeof op !== 'object') continue;
      const params = new Map<string, Param>(); let body: Endpoint['body'];
      const form: Record<string, any> = {};
      for (const p of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        if (!p || typeof p.name !== 'string') continue;
        if (p.in === 'body') { body = { contentType: (op.consumes ?? consumes).find(jsonType) ?? 'application/json', schema: p.schema }; continue; }
        if (p.in === 'formData') { form[p.name] = { type: p.type ?? 'string' }; continue; }
        const where = paramIn(p.in); if (!where) continue;
        params.set(`${where}:${p.name}`, { name: p.name.slice(0, 200), in: where, required: where === 'path' || !!p.required, schema: p.schema ?? (p.type ? { type: p.type, format: p.format, enum: p.enum } : undefined) });
      }
      if (!body && Object.keys(form).length) body = { contentType: 'application/x-www-form-urlencoded', schema: { type: 'object', properties: form } };
      const responses: Endpoint['responses'] = {};
      for (const [code, r] of Object.entries<any>(op.responses ?? {})) responses[String(code)] = { contentType: r?.schema ? 'application/json' : undefined, schema: r?.schema };
      const sec = Array.isArray(op.security) ? op.security : rootSecurity;
      const p2 = normPath(basePath + path);
      pushEndpoint(endpoints, { id: `${m.toUpperCase()} ${p2}`, method: m.toUpperCase(), path: p2, params: [...params.values()], body, responses,
        requiresAuth: sec === undefined ? null : sec.some((s: any) => s && Object.keys(s).length > 0), summary: typeof op.summary === 'string' ? op.summary.slice(0, 300) : undefined }, warnings);
    }
  }
  const schemes: string[] = Array.isArray(doc.schemes) && doc.schemes.length ? doc.schemes : ['https'];
  const serverHints = typeof doc.host === 'string' ? schemes.map(s => `${s}://${doc.host}${basePath}`) : [];
  if (!endpoints.length) warnings.add('No endpoints found in the spec');
  return { format: 'swagger2', title: String(doc.info?.title ?? 'API').slice(0, 200), serverHints, endpoints, warnings: [...warnings] };
}

// ---------- Postman v2.1 ----------
/** Turns concrete id-like segments into {id} placeholders. */
export function templatePath(p: string): string {
  return normPath(p).split('/').map(seg =>
    /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{24}$/i.test(seg) ? '{id}' : seg).join('/');
}

function fromPostman(doc: any): ApiModel {
  const warnings = new Set<string>(); const endpoints: Endpoint[] = []; const hosts = new Set<string>();
  const vars = new Map<string, string>();
  for (const v of Array.isArray(doc.variable) ? doc.variable : []) if (typeof v?.key === 'string') vars.set(v.key, String(v.value ?? ''));
  const sub = (s: string) => s.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, k) => vars.has(k) ? vars.get(k)! : (warnings.add(`Postman variable {{${k}}} has no value`), all));
  const collectionAuth = doc.auth && doc.auth.type && doc.auth.type !== 'noauth';
  const visit = (items: any[], depth: number, inheritedAuth: boolean) => {
    if (depth > 20) { warnings.add('Postman folders nested too deeply; deeper items skipped'); return; }
    for (const it of Array.isArray(items) ? items : []) {
      const auth = it?.auth ? it.auth.type !== 'noauth' : inheritedAuth;
      if (Array.isArray(it?.item)) { visit(it.item, depth + 1, auth); continue; }
      const r = it?.request; if (!r) continue;
      const method = String(typeof r === 'string' ? 'GET' : r.method ?? 'GET').toUpperCase();
      if (!METHODS.includes(method.toLowerCase())) continue;
      const rawUrl = typeof r === 'string' ? r : typeof r.url === 'string' ? r.url : r.url?.raw ?? '';
      let full = sub(String(rawUrl)).slice(0, 2000);
      let pathPart = full; let query = '';
      const m = full.match(/^(https?:\/\/[^/?#]+)?([^?#]*)(\?[^#]*)?/i);
      if (m) { if (m[1]) hosts.add(m[1]); pathPart = m[2] || '/'; query = m[3] ?? ''; }
      if (!m?.[1] && /^\{\{/.test(full)) { pathPart = full.replace(/^\{\{[^}]+\}\}/, '').split('?')[0]; }
      const concrete = normPath(pathPart.replace(/\/:([A-Za-z_][\w-]*)/g, '/{$1}'));
      const path = templatePath(concrete);
      const params: Param[] = [];
      for (const seg of path.matchAll(/\{([^}]+)\}/g)) params.push({ name: seg[1], in: 'path', required: true });
      for (const [k] of new URLSearchParams(query.slice(1))) if (k) params.push({ name: k.slice(0, 200), in: 'query', required: false });
      let body: Endpoint['body'];
      if (r.body?.mode === 'raw' && typeof r.body.raw === 'string') {
        let example: unknown = r.body.raw.slice(0, 100_000);
        try { example = JSON.parse(sub(r.body.raw)); } catch { /* not JSON: keep raw text */ }
        body = { contentType: typeof example === 'string' ? 'text/plain' : 'application/json', example };
      } else if (r.body?.mode === 'urlencoded' && Array.isArray(r.body.urlencoded)) {
        body = { contentType: 'application/x-www-form-urlencoded', example: Object.fromEntries(r.body.urlencoded.filter((x: any) => typeof x?.key === 'string').map((x: any) => [x.key, String(x.value ?? '')])) };
      }
      pushEndpoint(endpoints, { id: `${method} ${path}`, method, path, params, body, responses: {}, requiresAuth: auth ? true : null,
        summary: typeof it.name === 'string' ? it.name.slice(0, 300) : undefined, examplePath: concrete.includes('{') ? undefined : concrete }, warnings);
    }
  };
  visit(doc.item, 0, !!collectionAuth);
  if (!endpoints.length) warnings.add('No requests found in the collection');
  return { format: 'postman', title: String(doc.info?.name ?? 'Postman collection').slice(0, 200), serverHints: [...hosts].slice(0, 20), endpoints, warnings: [...warnings] };
}

// ---------- crawler traffic ----------
/** Endpoints the web crawler saw the app call (same origin as appUrl only). */
export function fromTraffic(requests: Array<{ method: string; url: string; status?: number; responseHeaders?: Record<string, string> }>, appUrl: string): ApiModel {
  const warnings = new Set<string>(); const endpoints: Endpoint[] = [];
  let origin: string; try { origin = new URL(appUrl).origin; } catch { throw new SpecError('Invalid app URL'); }
  for (const r of requests) {
    let u: URL; try { u = new URL(r.url); } catch { continue; }
    if (u.origin !== origin) continue;
    const ct = String(r.responseHeaders?.['content-type'] ?? '');
    if (!/json/i.test(ct) && !/^\/(api|v\d+|graphql|rest)\b/i.test(u.pathname)) continue;   // API calls, not pages/assets
    const method = r.method.toUpperCase(); if (!METHODS.includes(method.toLowerCase())) continue;
    const path = templatePath(u.pathname);
    const params: Param[] = [...path.matchAll(/\{([^}]+)\}/g)].map(m => ({ name: m[1], in: 'path' as const, required: true }));
    for (const [k] of u.searchParams) if (!params.some(p => p.in === 'query' && p.name === k)) params.push({ name: k.slice(0, 200), in: 'query', required: false });
    pushEndpoint(endpoints, { id: `${method} ${path}`, method, path, params, responses: r.status ? { [String(r.status)]: { contentType: ct || undefined } } : {}, requiresAuth: null, examplePath: normPath(u.pathname) }, warnings);
  }
  return { format: 'traffic', title: `Traffic seen on ${origin}`, serverHints: [origin], endpoints, warnings: [...warnings] };
}
