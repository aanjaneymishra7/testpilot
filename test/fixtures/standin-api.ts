/**
 * A stand-in customer API for tests, in two versions:
 *   vulnerable: IDOR/BOLA, admin endpoint open to users (BFLA), missing auth, mass assignment, SQL error leakage,
 *               no login rate limit, schema drift (wrong types, undocumented fields/status codes), weak CORS
 *   correct:    the same API done right (every check must stay quiet on it)
 * It records every request it receives, so tests can prove what did (and did not) reach it.
 */
import http from 'node:http';

export const TOKENS = { alice: 'tok-alice-0123456789abcdef', bob: 'tok-bob-0123456789abcdef', admin: 'tok-admin-0123456789abcdef' };
const USERS: Record<string, { id: number; name: string; email: string; role: string }> = {
  [TOKENS.alice]: { id: 1, name: 'Alice', email: 'alice@shop.io', role: 'user' },
  [TOKENS.bob]: { id: 2, name: 'Bob', email: 'bob@shop.io', role: 'user' },
  [TOKENS.admin]: { id: 3, name: 'Root', email: 'root@shop.io', role: 'admin' },
};
const byId = (id: number) => Object.values(USERS).find(u => u.id === id);

export function standinSpec(base: string) {
  const user = { type: 'object', required: ['id', 'name', 'email'], additionalProperties: false, properties: { id: { type: 'integer' }, name: { type: 'string' }, email: { type: 'string', format: 'email' } } };
  const bearer = [{ bearer: [] }];
  return {
    openapi: '3.0.3', info: { title: 'Stand-in Shop' }, servers: [{ url: base }], security: bearer,
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas: { User: user } },
    paths: {
      '/api/health': { get: { security: [], responses: { 200: { content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } } } } },
      '/api/me': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } }, 401: {} } } },
      '/api/users/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } }, 401: {}, 403: {}, 404: {} } },
        patch: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } }, responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } }, 400: {}, 401: {}, 403: {} } },
      },
      '/api/admin/stats': { get: { responses: { 200: { content: { 'application/json': { schema: { type: 'object' } } } }, 401: {}, 403: {} } } },
      '/api/orders': { get: { parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } }], responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, total: { type: 'number' } } } } } } }, 401: {} } } },
      '/api/search': { get: { security: [], parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } } }, 400: {} } } },
      '/api/items/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: { content: { 'application/json': { schema: { type: 'object', required: ['id', 'price'], properties: { id: { type: 'integer' }, price: { type: 'number' } } } } } }, 404: {} } } },
      '/api/login': { post: { security: [], requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } } } } } }, responses: { 200: {}, 401: {}, 429: {} } } },
    },
  };
}

export interface Hit { method: string; path: string; auth: string; body: string; }

export async function startStandinApi(port: number, host = '127.0.0.2', opts: { vulnerable: boolean }) {
  const hits: Hit[] = [];
  const loginFails = new Map<string, number>();
  const srv = http.createServer((q, s) => {
    let raw = ''; q.on('data', c => { raw += c; }); q.on('end', () => {
      const u = new URL(q.url!, 'http://x'); const auth = String(q.headers.authorization ?? '').replace(/^Bearer /, '');
      hits.push({ method: q.method!, path: u.pathname + u.search, auth, body: raw });
      const me = USERS[auth];
      const json = (code: number, body: unknown, extra: Record<string, string> = {}) => {
        s.writeHead(code, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', ...(opts.vulnerable ? { 'access-control-allow-origin': String(q.headers.origin ?? '*'), 'access-control-allow-credentials': 'true', 'x-powered-by': 'Express' } : {}), ...extra });
        s.end(JSON.stringify(body));
      };
      let body: any = {}; try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: 'bad json' }); }
      const p = u.pathname;
      if (p === '/openapi.json') return json(200, standinSpec(`http://${host}:${port}`));
      if (p === '/api/health') return json(200, { ok: true });
      if (p === '/api/login' && q.method === 'POST') {
        const n = (loginFails.get(String(body.email)) ?? 0) + 1; loginFails.set(String(body.email), n);
        if (!opts.vulnerable && n > 5) return json(429, { error: 'too many attempts' }, { 'retry-after': '60' });
        return json(401, { error: 'invalid credentials' });
      }
      if (p === '/api/orders' && q.method === 'GET') {
        if (!me && !opts.vulnerable) return json(401, { error: 'login required' });
        return json(200, [{ id: 10, total: 99.5 }]);
      }
      if (p === '/api/search' && q.method === 'GET') {
        const term = u.searchParams.get('q') ?? '';
        if (/['"]/.test(term)) return opts.vulnerable ? json(500, { error: "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version near ''' at line 1" }) : json(400, { error: 'invalid search' });
        return json(200, ['result']);
      }
      if (!me) return json(401, { error: 'login required' });
      if (p === '/api/me') return json(200, { id: me.id, name: me.name, email: me.email });
      if (p === '/api/admin/stats') return (me.role === 'admin' || opts.vulnerable) ? json(200, { users: 3, revenue: 12345 }) : json(403, { error: 'admins only' });
      const um = p.match(/^\/api\/users\/([^/]+)$/);
      if (um) {
        const id = Number(um[1]); const target = byId(id);
        if (!Number.isInteger(id)) return json(400, { error: 'bad id' });
        if (!opts.vulnerable && id !== me.id && me.role !== 'admin') return json(403, { error: 'forbidden' });
        if (!target) return json(404, { error: 'not found' });
        if (q.method === 'GET') return json(200, opts.vulnerable ? { id: target.id, name: target.name, email: target.email, passwordHash: '$2b$10$abc' } : { id: target.id, name: target.name, email: target.email });
        if (q.method === 'PATCH') {
          if (!opts.vulnerable && Object.keys(body).some(k => k !== 'name')) return json(400, { error: 'unknown field' });
          const updated = { ...target, ...(opts.vulnerable ? body : { name: body.name ?? target.name }) };   // vulnerable: mass assignment
          return json(200, opts.vulnerable ? updated : { id: updated.id, name: updated.name, email: updated.email });
        }
      }
      const im = p.match(/^\/api\/items\/([^/]+)$/);
      if (im) {
        if (im[1] === '0') return opts.vulnerable ? json(500, { error: 'TypeError: Cannot read properties of undefined (reading \'price\')\n    at /srv/app/items.js:42:17' }) : json(404, { error: 'not found' });
        return json(200, opts.vulnerable ? { id: String(im[1]), price: 'free' } : { id: Number(im[1]), price: 9.99 });  // vulnerable: wrong types
      }
      json(404, { error: 'not found' });
    });
  });
  await new Promise<void>(r => srv.listen(port, host, r));
  return { hits, url: `http://${host}:${port}`, close: () => { srv.closeAllConnections(); return new Promise<void>(r => srv.close(() => r())); } };
}
