/**
 * Phase 14: API testing without a spec. Builds an OpenAPI 3 document from the API calls the website itself made during a
 * run (same site, fetch/XHR-like requests with JSON). Only STRUCTURE is kept: methods, paths (ids → {id}), query parameter
 * names, JSON body field names/types, status codes. Never values (they may be secrets or personal data).
 * (tested: test/phase1x-*.test.ts)
 */
import type { CapturedRequest } from '../engine/types.js';

export const LEARN_LIMITS = { endpoints: 200, fields: 50, depth: 3 };
const ID = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[A-Za-z0-9_-]{20,})$/i;
const STATIC = /\.(js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map|html?)$/i;
type Schema = { type: string; properties?: Record<string, Schema>; items?: Schema };

function schemaOf(v: unknown, depth = 0): Schema {
  if (Array.isArray(v)) return { type: 'array', items: v.length && depth < LEARN_LIMITS.depth ? schemaOf(v[0], depth + 1) : { type: 'string' } };
  if (v && typeof v === 'object') { if (depth >= LEARN_LIMITS.depth) return { type: 'object' };
    const props: Record<string, Schema> = {}; for (const k of Object.keys(v).slice(0, LEARN_LIMITS.fields)) if (/^[A-Za-z0-9_.$-]{1,60}$/.test(k)) props[k] = schemaOf((v as any)[k], depth + 1);
    return { type: 'object', properties: props }; }
  return { type: typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v === 'boolean' ? 'boolean' : 'string' };
}
const isJson = (h?: Record<string, string>) => /json/i.test(h?.['content-type'] ?? '');

export function learnSpec(siteUrl: string, requests: CapturedRequest[]): { spec: object; endpoints: number } | null {
  const origin = new URL(siteUrl).origin; const ops = new Map<string, any>();
  for (const r of requests.slice(0, 5000)) {
    let u: URL; try { u = new URL(r.url); } catch { continue; }
    if (u.origin !== origin || STATIC.test(u.pathname)) continue;
    const method = r.method.toLowerCase(); if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
    const apiLike = isJson(r.responseHeaders) || isJson(r.headers) || /^\/(api|graphql|v\d+)\b/i.test(u.pathname);
    if (!apiLike || (method === 'get' && !isJson(r.responseHeaders))) continue;
    const params: string[] = []; let n = 0;
    const path = '/' + u.pathname.split('/').filter(Boolean).map(seg => { if (ID.test(seg) || !/^([A-Za-z][A-Za-z_-]{0,39}|v\d{1,3})$/.test(seg)) { const p = n++ ? `id${n}` : 'id'; params.push(p); return `{${p}}`; } return seg.replace(/[{}]/g, ''); }).join('/');
    const key = `${method} ${path}`; let op = ops.get(key);
    if (!op) { if (ops.size >= LEARN_LIMITS.endpoints) continue;
      op = { summary: `Seen on the website (${method.toUpperCase()} ${path})`, parameters: [...params.map(p => ({ name: p, in: 'path', required: true, schema: { type: 'string' } }))], responses: {} as Record<string, any> };
      ops.set(key, op); }
    for (const q of [...u.searchParams.keys()].slice(0, 20)) if (/^[A-Za-z0-9_.[\]-]{1,60}$/.test(q) && !op.parameters.some((x: any) => x.name === q && x.in === 'query')) op.parameters.push({ name: q, in: 'query', required: false, schema: { type: 'string' } });
    if (r.postData && isJson(r.headers) && !op.requestBody) { try { op.requestBody = { content: { 'application/json': { schema: schemaOf(JSON.parse(r.postData)) } } }; } catch {} }
    if (r.status) { const sc = String(r.status); if (!op.responses[sc]) { let schema: Schema | undefined; if (r.responseSample && isJson(r.responseHeaders)) { try { schema = schemaOf(JSON.parse(r.responseSample)); } catch {} }
      op.responses[sc] = { description: `Seen: HTTP ${sc}`, ...(schema ? { content: { 'application/json': { schema } } } : {}) }; } }
    if (r.headers['authorization'] || r.headers['cookie']) op.security = [{ seen: [] }];
  }
  if (!ops.size) return null;
  const paths: Record<string, any> = {};
  for (const [k, op] of ops) { const [m, p] = k.split(' '); if (!Object.keys(op.responses).length) op.responses.default = { description: 'Seen on the website' }; (paths[p] ??= {})[m] = op; }
  return { endpoints: ops.size, spec: { openapi: '3.0.3', info: { title: `Learned from ${new URL(siteUrl).host}`, version: new Date().toISOString().slice(0, 10), description: 'Built by TestPilot from the API calls the website made during a run. Check it before relying on it.' },
    servers: [{ url: origin }], components: { securitySchemes: { seen: { type: 'http', scheme: 'bearer', description: 'The website sent credentials with these calls.' } } }, paths } };
}
