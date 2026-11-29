// Round 32: "needle in a haystack" API test. NeedleBank (test/stress/needlebank.mjs) hides 24 subtle bugs; every one that can be
// found without guessing a magic value must be reported, the test data must be left as it was, and a CLEAN twin API must
// produce no critical/major findings (no false alarms).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { executeApiRun } from '../src/api-testing/job.js';

const run = async (base: string, idents: Array<[string, string]>) => executeApiRun({ kind: 'api', url: base, specText: await (await fetch(base + '/openapi.json')).text(),
  identities: idents.map(([n, u]) => ({ name: n, kind: 'login', value: JSON.stringify({ url: '/auth/login', body: { username: u, password: u + '-pw' }, tokenPath: 'token' }) })),
  approvedHosts: [{ host: '127.0.0.1', includeSubdomains: false }], guard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] }, aggressive: true, allowDelete: true, rateLimitProbe: true } as any,
  { id: '00000000-0000-0000-0000-0000000000c1', findings: [], requests: [], pagesVisited: [], artifacts: [] } as any, mkdtempSync(join(tmpdir(), 'nbt-')));

const EXPECT: Record<string, RegExp> = {
  N1: /accepts a login token with alg "none"/, N2: /bob can read alice's data through GET \/accounts\/\{id\}\/transactions/, N3: /bob can read alice's data through GET \/statements \(id in the query\)/,
  N4: /bob can CHANGE alice's object with PATCH \/accounts\/\{id\}/, N5: /bob can DELETE alice's objects with DELETE \/payees\/\{id\}/, N6: /Mass assignment: PATCH \/me/,
  N7: /GET \/accounts\/\{id\}\/transactions exposes sensitive fields: passwordHash/, N8: /\$\.data\[3\]\.amount is string/, N9: /blind SQL injection in "q"/,
  N10: /POST \/transfers: .*reference.* database error/, N11: /POST \/transfers accepted invalid data \("amount" below its minimum/, N12: /GET \/accounts\/\{id\}: .*"id".* stack trace/,
  N13: /GET \/accounts\/\{id\} crashes \(500\) when "id" is a huge number/, N14: /allows Origin "null" with credentials/, N15: /User enumeration: \/auth\/login/,
  N16: /exact software versions \(Server: Apache\/2\.2\.3/, N17: /GET \/payees\/\{id\}: .*leak a database query/, N18: /No rate limiting: .*\/auth\/otp\/verify/,
  N19: /GET \/transactions with a large limit returns \d+ records that belong to OTHER users/, N21: /PUT \/accounts\/\{id\}\/nickname changes data WITHOUT logging in/,
  N22: /normal user alice can use the admin endpoint \/v2\/internal\/users/, N23: /response HEADER contains a connection string with a password/, N24: /GET \/payees\/\{id\}: HTML in "id" is echoed back unescaped/,
};

test('NeedleBank: every findable needle is caught; test data left as it was', { timeout: 300_000 }, async () => {
  const srv = spawn('node', ['test/stress/needlebank.mjs'], { env: { ...process.env, PORT: '7720' }, stdio: 'ignore' }); await new Promise(r => setTimeout(r, 600));
  try {
    const r = await run('http://127.0.0.1:7720', [['alice', 'alice'], ['bob', 'bob']]); const all = r.findings.map(f => f.message).join('\n');
    const missed = Object.entries(EXPECT).filter(([, re]) => !re.test(all)).map(([k]) => k);
    assert.deepEqual(missed, [], 'missed needles:\n' + all);
    const s = await (await fetch('http://127.0.0.1:7720/__state')).json();
    assert.deepEqual([s.accounts['101'].name, s.accounts['202'].name, s.accounts['101'].balance, s.accounts['202'].balance, s.users['1'].name, s.users['1'].profile.isAdmin, Object.keys(s.payees)],
      ['Alice checking', 'Bob checking', 5000, 300, 'Alice A', false, ['1', '2']], 'real data restored, test objects removed');
  } finally { srv.kill(); }
});

// ---------- CleanBank: same shape, no bugs ----------
const KEY = 'clean'; const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (p: object) => { const h = b64('{"alg":"HS256","typ":"JWT"}'), b = b64(JSON.stringify(p)); return `${h}.${b}.${createHmac('sha256', KEY).update(h + '.' + b).digest('base64url')}`; };
const verify = (t: string) => { const [h, b, s] = t.split('.'); if (!h || !b || !s) return null; try { if (JSON.parse(Buffer.from(h, 'base64url').toString()).alg !== 'HS256') return null; } catch { return null; }
  return createHmac('sha256', KEY).update(h + '.' + b).digest('base64url') === s ? JSON.parse(Buffer.from(b, 'base64url').toString()) : null; };
function cleanBank(port: number) {
  const accounts: any = { 101: { id: 101, owner: 1, name: 'A', balance: 5 }, 202: { id: 202, owner: 2, name: 'B', balance: 5 } }; const payees: any = { 1: { id: 1, owner: 1, name: 'L' }, 2: { id: 2, owner: 2, name: 'G' } };
  const tx: any = { 101: [{ id: 1, amount: 1, currency: 'EUR' }], 202: [{ id: 2, amount: 2, currency: 'EUR' }] }; let next = 10; const fails: Record<string, number> = {};
  const spec = { openapi: '3.0.3', info: { title: 'Clean', version: '1' }, components: { securitySchemes: { jwt: { type: 'http', scheme: 'bearer' } } }, security: [{ jwt: [] }],
    paths: { '/auth/login': { post: { security: [], requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } } } } }, responses: { 200: { description: 'ok' }, 401: { description: 'no' }, 429: { description: 'slow down' } } } },
      '/me': { get: { responses: { 200: { description: 'me' } } } }, '/accounts': { get: { responses: { 200: { description: 'l' } } } },
      '/accounts/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], get: { responses: { 200: { description: 'a' }, 400: { description: 'bad' }, 404: { description: 'nf' } } },
        patch: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } } } } } }, responses: { 200: { description: 'ok' }, 400: { description: 'bad' }, 404: { description: 'nf' } } } },
      '/accounts/{id}/transactions': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], get: { responses: { 200: { description: 't' }, 400: { description: 'bad' }, 404: { description: 'nf' } } } },
      '/transactions': { get: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', maximum: 100 } }], responses: { 200: { description: 'mine' }, 400: { description: 'bad' } } } },
      '/payees': { get: { responses: { 200: { description: 'l' } } }, post: { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 60 } } } } } }, responses: { 201: { description: 'c' }, 400: { description: 'bad' } } } },
      '/payees/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], get: { responses: { 200: { description: 'p' }, 400: { description: 'bad' }, 404: { description: 'nf' } } }, delete: { responses: { 204: { description: 'gone' }, 400: { description: 'bad' }, 404: { description: 'nf' } } } },
      '/search': { get: { parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'r' } } } } } };
  return new Promise<http.Server>(ok => { const s = http.createServer(async (q, res) => {
    const u = new URL(q.url!, 'http://x'); let body = ''; for await (const c of q) body += c; const jb = () => { try { return JSON.parse(body); } catch { return undefined; } };
    const J = (c: number, v?: unknown) => { res.writeHead(c, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' }); res.end(v === undefined ? '' : JSON.stringify(v)); };
    if (u.pathname === '/openapi.json') return J(200, spec);
    if (u.pathname === '/auth/login') { const b = jb() ?? {}; const ok = ({ alice: 1, bob: 2 } as any)[b.username]; const key = String(q.socket.remoteAddress);
      if ((fails[key] ?? 0) >= 10) return J(429, { error: 'too many attempts' });
      if (ok && b.password === b.username + '-pw') return J(200, { token: sign({ sub: ok }) }); fails[key] = (fails[key] ?? 0) + 1; return J(401, { error: 'invalid credentials' }); }
    const me = verify(String(q.headers.authorization ?? '').replace(/^Bearer /, ''))?.sub; if (!me) return J(401, { error: 'login required' });
    const id = (v: string) => /^[1-9]\d{0,8}$/.test(v) ? v : null;
    if (u.pathname === '/me') return J(200, { id: me, name: me === 1 ? 'Alice' : 'Bob' });
    if (u.pathname === '/accounts') return J(200, Object.values(accounts).filter((a: any) => a.owner === me));
    const m = /^\/accounts\/([^/]+)(\/transactions)?$/.exec(u.pathname);
    if (m) { if (!id(m[1])) return J(400, { error: 'bad id' }); const a = accounts[m[1]]; if (!a || a.owner !== me) return J(404, { error: 'not found' });
      if (m[2]) return J(200, { data: tx[m[1]] });
      if (q.method === 'PATCH') { const b = jb(); if (!b || (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 40))) return J(400, { error: 'bad' }); if (b.name) a.name = b.name; return J(200, a); }
      return J(200, a); }
    if (u.pathname === '/transactions') { const l = Number(u.searchParams.get('limit') ?? 20); if (!Number.isInteger(l) || l < 1 || l > 100) return J(400, { error: 'limit 1-100' }); return J(200, Object.entries(tx).filter(([k]) => accounts[k].owner === me).flatMap(([, v]) => v as any[])); }
    if (u.pathname === '/payees' && q.method === 'GET') return J(200, Object.values(payees).filter((p: any) => p.owner === me));
    if (u.pathname === '/payees' && q.method === 'POST') { const b = jb(); if (!b || typeof b.name !== 'string' || !b.name.trim() || b.name.length > 60) return J(400, { error: 'name' }); const n = next++; payees[n] = { id: n, owner: me, name: b.name }; return J(201, payees[n]); }
    const pm = /^\/payees\/([^/]+)$/.exec(u.pathname);
    if (pm) { if (!id(pm[1])) return J(400, { error: 'bad id' }); const p = payees[pm[1]]; if (!p || p.owner !== me) return J(404, { error: 'not found' }); if (q.method === 'DELETE') { delete payees[pm[1]]; return J(204); } return J(200, p); }
    if (u.pathname === '/search') return J(200, { results: [] });
    return J(404, { error: 'not found' });
  }); s.listen(port, '127.0.0.1', () => ok(s)); });
}

test('CleanBank: a correct API of the same shape gets no critical or major findings (no false alarms)', { timeout: 300_000 }, async () => {
  const s = await cleanBank(7721);
  try {
    const r = await run('http://127.0.0.1:7721', [['alice', 'alice'], ['bob', 'bob']]);
    const bad = r.findings.filter(f => f.severity === 'critical' || f.severity === 'major').map(f => f.message);
    assert.deepEqual(bad, []); assert.equal(r.status, 'passed');
  } finally { s.close(); }
});
