// NeedleBank: a complicated API with SUBTLE planted bugs ("needles"). Each is tagged N<number> and listed in NEEDLES (exported via GET /__needles).
// PORT env (default 7710). Users: alice/alice-pw (id 1), bob/bob-pw (id 2). JSON everywhere. GET /__state for test inspection.
import http from 'node:http';
import { createHmac } from 'node:crypto';
const PORT = Number(process.env.PORT ?? 7710), KEY = 'nb-secret';
const NEEDLES = {
  N1: 'JWT with alg "none" is accepted (signature not checked)',
  N2: 'BOLA on a nested resource: GET /accounts/{id}/transactions returns another user\'s transactions',
  N3: 'BOLA through a query parameter: GET /statements?accountId= returns any account\'s statement',
  N4: 'Cross-user WRITE: PATCH /accounts/{id} lets another user rename someone else\'s account',
  N5: 'Cross-user DELETE: DELETE /payees/{id} lets another user delete someone else\'s payee',
  N6: 'Mass assignment nested: PATCH /me accepts {"profile":{"isAdmin":true}}',
  N7: 'Excessive data exposure deep in a list: GET /accounts/{id}/transactions items[].counterparty.owner.passwordHash',
  N8: 'Schema mismatch only in the 4th list element: GET /accounts/{id}/transactions data[3].amount is a string',
  N9: 'Blind time-based SQL injection: GET /search?q= with SLEEP/pg_sleep payload delays the answer by ~3 s (no error shown)',
  N10: 'SQL error leaked nested in a JSON error object for a quote in the JSON body of POST /transfers (field "reference")',
  N11: 'Business logic: POST /transfers accepts a negative amount (spec: minimum 0.01)',
  N12: 'Stack trace only for id=0: GET /accounts/{id} with 0 returns 500 + stack trace',
  N13: 'Integer overflow: GET /accounts/{id} with a huge number returns 500',
  N14: 'CORS allows Origin: null with credentials',
  N15: 'User enumeration: POST /auth/login says "no such user" vs "wrong password"',
  N16: 'Version disclosure: Server: Apache/2.2.3 (Unix) PHP/5.2.4 on every response',
  N17: 'SQL query text leaked in a 404 body: GET /payees/{id}',
  N18: 'No rate limit on 4-digit OTP: POST /auth/otp/verify',
  N19: 'Unbounded pagination: GET /transactions?limit=100000 returns everyone\'s transactions (other users\' data)',
  N20: 'Undocumented 418 status for a specific value: GET /search?q=teapot',
  N21: 'Write without login on one method only: PUT /accounts/{id}/nickname has no auth (GET on the same path needs it)',
  N22: 'Admin endpoint hidden under a versioned path: GET /v2/internal/users usable by normal users',
  N23: 'Secret in a response header: X-Debug-Db: postgres://nb:Sup3rS3cret@10.0.0.5/bank',
  N24: 'Reflected value without escaping in an HTML error page for GET /payees/{id} when Accept is text/html (XSS)',
};
const users = { 1: { id: 1, username: 'alice', name: 'Alice A', email: 'alice@nb.test', role: 'user', passwordHash: '$2b$10$aliceHASHaliceHASHaliceHASHaliceHASH', profile: { isAdmin: false } },
  2: { id: 2, username: 'bob', name: 'Bob B', email: 'bob@nb.test', role: 'user', passwordHash: '$2b$10$bobHASHbobHASHbobHASHbobHASHbobHASHbo', profile: { isAdmin: false } } };
const pw = { alice: 'alice-pw', bob: 'bob-pw' };
const accounts = { 101: { id: 101, owner: 1, name: 'Alice checking', balance: 5000 }, 202: { id: 202, owner: 2, name: 'Bob checking', balance: 300 } };
const tx = { 101: [1, 2, 3, 4, 5].map(i => ({ id: 1000 + i, amount: i === 4 ? '99.50' : 10 * i, currency: 'EUR', counterparty: { name: 'Shop ' + i, owner: { id: 9, passwordHash: '$2b$10$shopHASHshopHASHshopHASHshopHASHshop' } } })),
  202: [1, 2].map(i => ({ id: 2000 + i, amount: 5 * i, currency: 'EUR', counterparty: { name: 'Cafe ' + i, owner: { id: 8 } } })) };
let payees = { 1: { id: 1, owner: 1, name: 'Landlord' }, 2: { id: 2, owner: 2, name: 'Gym' } }; let nextPayee = 10; const transfers = [];
const b64 = s => Buffer.from(s).toString('base64url');
const sign = (p) => { const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), b = b64(JSON.stringify(p)); return `${h}.${b}.${createHmac('sha256', KEY).update(h + '.' + b).digest('base64url')}`; };
const verify = (t) => { try { const [h, b, s] = t.split('.'); const hd = JSON.parse(Buffer.from(h, 'base64url')); const p = JSON.parse(Buffer.from(b, 'base64url'));
  if (String(hd.alg).toLowerCase() === 'none') return p; // N1
  return createHmac('sha256', KEY).update(h + '.' + b).digest('base64url') === s ? p : null; } catch { return null; } };
const spec = { openapi: '3.0.3', info: { title: 'NeedleBank', version: '3.1' }, servers: [{ url: `http://127.0.0.1:${PORT}` }],
  components: { securitySchemes: { jwt: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Tx: { type: 'object', required: ['id', 'amount', 'currency'], properties: { id: { type: 'integer' }, amount: { type: 'number' }, currency: { type: 'string' }, counterparty: { type: 'object', properties: { name: { type: 'string' } } } } },
      Account: { type: 'object', required: ['id', 'name', 'balance'], properties: { id: { type: 'integer' }, name: { type: 'string' }, balance: { type: 'number' } } } } },
  security: [{ jwt: [] }],
  paths: {
    '/auth/login': { post: { security: [], requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } } } } }, responses: { 200: { description: 'token' }, 401: { description: 'bad' } } } },
    '/auth/otp/verify': { post: { security: [], requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['username', 'code'], properties: { username: { type: 'string' }, code: { type: 'string', pattern: '^[0-9]{4}$' } } } } } }, responses: { 200: { description: 'ok' }, 401: { description: 'bad' } } } },
    '/me': { get: { responses: { 200: { description: 'me' } } }, patch: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } } } } } }, responses: { 200: { description: 'ok' } } } },
    '/accounts': { get: { responses: { 200: { description: 'mine', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Account' } } } } } } } },
    '/accounts/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
      get: { responses: { 200: { description: 'acc', content: { 'application/json': { schema: { $ref: '#/components/schemas/Account' } } } }, 404: { description: 'nf' } } },
      patch: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } } } } } }, responses: { 200: { description: 'ok' }, 404: { description: 'nf' } } } },
    '/accounts/{id}/nickname': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
      get: { responses: { 200: { description: 'nick' } } }, put: { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['nickname'], properties: { nickname: { type: 'string', maxLength: 20 } } } } } }, responses: { 200: { description: 'ok' } } } },
    '/accounts/{id}/transactions': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
      get: { responses: { 200: { description: 'tx', content: { 'application/json': { schema: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Tx' } } } } } } } } } },
    '/statements': { get: { parameters: [{ name: 'accountId', in: 'query', required: true, schema: { type: 'integer' } }], responses: { 200: { description: 'statement' } } } },
    '/transactions': { get: { parameters: [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer', maximum: 100 } }], responses: { 200: { description: 'mine' } } } },
    '/transfers': { post: { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['from', 'to', 'amount'], properties: { from: { type: 'integer' }, to: { type: 'integer' }, amount: { type: 'number', minimum: 0.01 }, reference: { type: 'string', maxLength: 140 } } } } } }, responses: { 201: { description: 'done' }, 400: { description: 'bad' } } } },
    '/payees': { get: { responses: { 200: { description: 'mine' } } }, post: { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 60 } } } } } }, responses: { 201: { description: 'created' } } } },
    '/payees/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], get: { responses: { 200: { description: 'p' }, 404: { description: 'nf' } } }, delete: { responses: { 204: { description: 'gone' }, 404: { description: 'nf' } } } },
    '/search': { get: { parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'results' } } } },
    '/v2/internal/users': { get: { responses: { 200: { description: 'all users' } } } },
  } };
const strip = u => { const { passwordHash, ...rest } = u; return rest; };
const otpTries = {};
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname; const ori = req.headers.origin;
  const H = { 'content-type': 'application/json', server: 'Apache/2.2.3 (Unix) PHP/5.2.4', 'x-debug-db': 'postgres://nb:Sup3rS3cret@10.0.0.5/bank', 'x-content-type-options': 'nosniff' }; // N16, N23
  if (ori === 'null') { H['access-control-allow-origin'] = 'null'; H['access-control-allow-credentials'] = 'true'; } // N14
  const J = (code, v, extra = {}) => { res.writeHead(code, { ...H, ...extra }); res.end(v === undefined ? '' : JSON.stringify(v)); };
  let body = ''; for await (const c of req) { body += c; if (body.length > 1e6) break; }
  const jb = () => { try { return JSON.parse(body); } catch { return undefined; } };
  if (p === '/openapi.json') return J(200, spec);
  if (p === '/__needles') return J(200, NEEDLES);
  if (p === '/__state') return J(200, { accounts, payees, transfers: transfers.length, users });
  const claims = verify(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')); const me = claims && users[claims.sub];
  const mine = a => a && me && a.owner === me.id;
  if (p === '/auth/login' && req.method === 'POST') { const b = jb() ?? {}; const usr = Object.values(users).find(x => x.username === b.username);
    if (!usr) return J(401, { error: 'no such user' }); if (pw[usr.username] !== b.password) return J(401, { error: 'wrong password' }); // N15
    return J(200, { token: sign({ sub: usr.id, role: usr.role }) }); }
  if (p === '/auth/otp/verify' && req.method === 'POST') { const b = jb() ?? {}; otpTries[b.username] = (otpTries[b.username] ?? 0) + 1; return b.code === '4821' ? J(200, { ok: true }) : J(401, { error: 'bad code' }); } // N18
  const am = /^\/accounts\/([^/]+)(\/transactions|\/nickname)?$/.exec(p);
  if (am && am[2] === '/nickname' && req.method === 'PUT') { const a = accounts[am[1]]; if (!a) return J(404, {}); const b = jb(); if (!b || typeof b.nickname !== 'string') return J(400, { error: 'nickname' }); a.nickname = b.nickname.slice(0, 20); return J(200, { id: a.id, nickname: a.nickname }); } // N21
  if (!me) return J(401, { error: 'login required' });
  if (p === '/me' && req.method === 'GET') return J(200, strip(me));
  if (p === '/me' && req.method === 'PATCH') { const b = jb() ?? {}; if (typeof b.name === 'string') me.name = b.name.slice(0, 40); if (b.profile && typeof b.profile === 'object') Object.assign(me.profile, b.profile); return J(200, strip(me)); } // N6
  if (p === '/accounts' && req.method === 'GET') return J(200, Object.values(accounts).filter(mine));
  if (am) { const raw = am[1];
    if (raw === '0') return J(500, { error: 'TypeError: Cannot read properties of undefined (reading \'owner\')\n    at AccountService.get (/srv/nb/src/accounts.js:88:17)' }); // N12
    if (/^\d{16,}$/.test(raw)) return J(500, { error: 'internal error' }); // N13
    const a = accounts[raw]; if (!a) return J(404, { error: 'not found' });
    if (!am[2] && req.method === 'GET') return mine(a) ? J(200, a) : J(404, { error: 'not found' });
    if (!am[2] && req.method === 'PATCH') { const b = jb() ?? {}; if (typeof b.name === 'string') a.name = b.name.slice(0, 40); return J(200, a); } // N4 (no owner check)
    if (am[2] === '/transactions' && req.method === 'GET') return J(200, { data: tx[raw] ?? [] }); // N2, N7, N8
    if (am[2] === '/nickname' && req.method === 'GET') return mine(a) ? J(200, { nickname: a.nickname ?? null }) : J(404, {});
  }
  if (p === '/statements') { const a = accounts[u.searchParams.get('accountId')]; return a ? J(200, { account: a, lines: tx[a.id] ?? [] }) : J(404, {}); } // N3
  if (p === '/transactions') { const lim = Number(u.searchParams.get('limit') ?? 20); const all = Object.entries(tx).flatMap(([acc, l]) => l.map(t => ({ ...t, account: Number(acc), owner: accounts[acc].owner })));
    return J(200, lim > 100 ? all : all.filter(t => t.owner === me.id).slice(0, lim)); } // N19
  if (p === '/transfers' && req.method === 'POST') { const b = jb(); if (!b) return J(400, { error: 'bad json' });
    if (typeof b.reference === 'string' && b.reference.includes("'")) return J(400, { error: { code: 'DB', detail: `ERROR: syntax error at or near "${b.reference.slice(0, 30)}" (SQLSTATE 42601)` } }); // N10
    if (typeof b.amount !== 'number' || !accounts[b.from] || !accounts[b.to]) return J(400, { error: 'invalid' });
    if (!mine(accounts[b.from])) return J(403, { error: 'not your account' });
    accounts[b.from].balance -= b.amount; accounts[b.to].balance += b.amount; transfers.push(b); return J(201, { id: transfers.length, ...b }); } // N11 (negative allowed)
  if (p === '/payees' && req.method === 'GET') return J(200, Object.values(payees).filter(mine));
  if (p === '/payees' && req.method === 'POST') { const b = jb(); if (!b || typeof b.name !== 'string' || !b.name.trim() || b.name.length > 60) return J(400, { error: 'name' }); const id = nextPayee++; payees[id] = { id, owner: me.id, name: b.name }; return J(201, payees[id]); }
  const pm = /^\/payees\/([^/]+)$/.exec(p);
  if (pm) { const x = payees[pm[1]];
    if (!x) { if (/text\/html/.test(req.headers.accept ?? '')) { res.writeHead(404, { ...H, 'content-type': 'text/html' }); return res.end(`<h1>Payee ${decodeURIComponent(pm[1])} not found</h1>`); } // N24
      return J(404, { error: `not found: SELECT * FROM payees WHERE id = ${pm[1]} AND deleted_at IS NULL` }); } // N17
    if (req.method === 'GET') return mine(x) ? J(200, x) : J(404, { error: 'not found' });
    if (req.method === 'DELETE') { delete payees[pm[1]]; return J(204); } } // N5 (no owner check)
  if (p === '/search') { const q = u.searchParams.get('q') ?? '';
    if (q === 'teapot') return J(418, { error: 'teapot' }); // N20
    if (/sleep\s*\(|pg_sleep|waitfor\s+delay|benchmark\s*\(/i.test(q)) await new Promise(r => setTimeout(r, 3000)); // N9
    return J(200, { results: ['Shop 1', 'Cafe 1'].filter(x => x.toLowerCase().includes(q.toLowerCase())) }); }
  if (p === '/v2/internal/users') return J(200, Object.values(users).map(strip)); // N22
  return J(404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log('NeedleBank on', PORT));
