/** Phase 2B step 2: example builder + request engine (host rules, read-only, DELETE, budget, pace, SSRF, limits, redaction). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { importSpec } from '../src/api-testing/spec.js';
import { buildRequest, exampleFromSchema } from '../src/api-testing/examples.js';
import { ApiClient, type ClientOptions } from '../src/api-testing/client.js';
import { startStandinApi, standinSpec, TOKENS } from './fixtures/standin-api.js';

// Fake DNS: test hostnames -> local servers. 127.0.0.2 plays "the public internet"; 127.0.0.1 is "internal".
const DNS: Record<string, string> = { 'api.shop.test': '127.0.0.2', 'other.test': '127.0.0.2', 'internal.test': '127.0.0.1' };
const guard = { lookupFn: async (h: string) => [DNS[h] ?? '127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
let api: Awaited<ReturnType<typeof startStandinApi>>; let odd: http.Server; let internalHits = 0; let internal: http.Server;
const BASE = 'http://api.shop.test:5991';
before(async () => {
  api = await startStandinApi(5991, '127.0.0.2', { vulnerable: true });
  odd = http.createServer((q, s) => {
    if (q.url === '/slow') return void setTimeout(() => s.end('late'), 3000);
    if (q.url === '/big') { s.writeHead(200, { 'content-type': 'text/plain' }); return s.end(Buffer.alloc(5 * 1024 * 1024, 120)); }
    if (q.url === '/gzipbomb') { s.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' }); return s.end(zlib.gzipSync(Buffer.alloc(200 * 1024 * 1024))); }
    if (q.url === '/redirect') { s.writeHead(302, { location: 'http://internal.test:5993/secret' }); return s.end(); }
    if (q.url === '/echo') { s.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=SERVER-SESSION-123; HttpOnly' }); return s.end(JSON.stringify({ headers: q.headers })); }
    s.end('ok');
  });
  await new Promise<void>(r => odd.listen(5992, '127.0.0.2', r));
  internal = http.createServer((_q, s) => { internalHits++; s.end('INTERNAL'); });
  await new Promise<void>(r => internal.listen(5993, '127.0.0.1', r));
});
after(async () => { await api.close(); odd.closeAllConnections(); odd.close(); internal.close(); });
const client = (o: Partial<ClientOptions> = {}) => new ApiClient({ targetUrl: BASE, mode: 'read-only', guard, ...o });
const model = () => importSpec(JSON.stringify(standinSpec(BASE)));
const ep = (id: string) => model().endpoints.find(e => e.id === id)!;

// ---------- works ----------
test('examples: valid values from schemas (types, formats, enums, bounds, required), marked as test data', () => {
  assert.deepEqual(exampleFromSchema({ type: 'object', properties: { id: { type: 'integer', minimum: 5 }, email: { type: 'string', format: 'email' }, status: { enum: ['open', 'closed'] }, tags: { type: 'array', items: { type: 'string' } }, ro: { type: 'string', readOnly: true } } }),
    { id: 5, email: 'tp-test@example.com', status: 'open', tags: ['tp-test'] });
  assert.equal(exampleFromSchema({ type: 'string', minLength: 12 }), 'tp-testxxxxx');
  assert.equal(exampleFromSchema({ 'x-tp-cycle': '#/x' }), null);
  const r = buildRequest(ep('GET /api/search'), BASE); assert.equal(new URL(r.url).searchParams.get('q'), 'tp-test');
  const p = buildRequest(ep('PATCH /api/users/{id}'), BASE, { pathValues: { id: '2' } });
  assert.equal(new URL(p.url).pathname, '/api/users/2'); assert.equal(p.body, '{"name":"tp-test"}');
  assert.equal(new URL(buildRequest(ep('GET /api/users/{id}'), BASE, { pathValues: { id: '../admin' } }).url).pathname, '/api/users/..%2Fadmin', 'path values are encoded');
});

test('client: sends GETs with the identity, measures time, returns status/headers/body', async () => {
  const c = client();
  const { result } = await c.send(buildRequest(ep('GET /api/me'), BASE), { name: 'alice', kind: 'bearer', value: TOKENS.alice });
  assert.ok(result.ok); assert.equal(result.status, 200); assert.equal(JSON.parse(result.body).name, 'Alice'); assert.ok(result.ms >= 0);
  assert.equal(api.hits.at(-1)!.auth, TOKENS.alice);
});

// ---------- read-only by default ----------
test('read-only mode: no writes and no write-looking GETs ever reach the API; active mode allows writes; DELETE needs its own opt-in', async () => {
  const before = api.hits.length; const c = client();
  for (const req of [buildRequest(ep('PATCH /api/users/{id}'), BASE), buildRequest(ep('POST /api/login'), BASE), { method: 'GET', url: BASE + '/api/users/1/delete', headers: {}, endpointId: 'x' },
    { method: 'GET', url: BASE + '/api/users/1?_method=DELETE', headers: {}, endpointId: 'x' }, { method: 'GET', url: BASE + '/api/users/1', headers: { 'x-http-method-override': 'DELETE' }, endpointId: 'x' }]) {
    const { result } = await c.send(req as any); assert.equal(result.ok, false); assert.equal((result as any).reason, 'read_only', req.method + ' ' + req.url);
  }
  assert.equal(api.hits.length, before, 'nothing reached the API');
  const a = client({ mode: 'active' });
  assert.equal((await a.send(buildRequest(ep('PATCH /api/users/{id}'), BASE), { name: 'a', kind: 'bearer', value: TOKENS.alice })).result.ok, true);
  assert.equal(((await a.send({ method: 'DELETE', url: BASE + '/api/users/1', headers: {}, endpointId: 'x' })).result as any).reason, 'delete_not_allowed');
  assert.equal(((await a.send({ method: 'GET', url: BASE + '/api/users/1/delete', headers: {}, endpointId: 'x' })).result as any).reason, 'delete_not_allowed');
  assert.equal((await client({ mode: 'active', allowDelete: true }).send({ method: 'DELETE', url: BASE + '/api/users/1', headers: {}, endpointId: 'x' })).result.ok, true);
});

// ---------- host rules + SSRF ----------
test('hosts: only the target or approved hosts; spec servers and redirects can\'t lead anywhere else; internal addresses blocked', async () => {
  internalHits = 0;
  const c = client({ isApprovedHost: h => h === 'other.test' });
  for (const url of ['http://evil.test:5991/api/health', 'http://api.shop.test.evil.io:5991/', 'ftp://api.shop.test/x', 'not a url'])
    assert.equal(((await c.send({ method: 'GET', url, headers: {}, endpointId: 'x' })).result as any).reason, 'host_not_allowed', url);
  assert.equal((await c.send({ method: 'GET', url: 'http://other.test:5992/', headers: {}, endpointId: 'x' })).result.ok, true, 'approved host');
  const red = (await c.send({ method: 'GET', url: 'http://other.test:5992/redirect', headers: {}, endpointId: 'x' })).result as any;
  assert.equal(red.status, 302, 'redirect reported, not followed');
  const viaDns = client({ targetUrl: 'http://internal.test:5993/' });
  assert.equal(((await viaDns.send({ method: 'GET', url: 'http://internal.test:5993/secret', headers: {}, endpointId: 'x' })).result as any).reason, 'blocked_address');
  assert.equal(internalHits, 0, 'the internal server was never contacted');
});

// ---------- budgets and limits ----------
test('budget, pace, timeout, body cap and gzip bombs are all enforced', async () => {
  const b = client({ maxRequests: 3 });
  for (let i = 0; i < 3; i++) assert.equal((await b.send(buildRequest(ep('GET /api/health'), BASE))).result.ok, true);
  assert.equal(((await b.send(buildRequest(ep('GET /api/health'), BASE))).result as any).reason, 'budget_exhausted');
  const paced = client({ perHostRps: 20 }); const t0 = Date.now();
  await Promise.all(Array.from({ length: 30 }, () => paced.send(buildRequest(ep('GET /api/health'), BASE))));
  assert.ok(Date.now() - t0 >= 1300, `30 requests at 20/s took ${Date.now() - t0} ms`);
  const slow = await client({ isApprovedHost: () => true, timeoutMs: 500 }).send({ method: 'GET', url: 'http://other.test:5992/slow', headers: {}, endpointId: 'x' });
  assert.equal((slow.result as any).reason, 'timeout');
  const big = (await client({ isApprovedHost: () => true }).send({ method: 'GET', url: 'http://other.test:5992/big', headers: {}, endpointId: 'x' })).result as any;
  assert.equal(big.truncated, true); assert.ok(big.body.length <= 1024 * 1024);
  const rss0 = process.memoryUsage().rss;
  const bomb = (await client({ isApprovedHost: () => true }).send({ method: 'GET', url: 'http://other.test:5992/gzipbomb', headers: {}, endpointId: 'x' })).result as any;
  assert.equal(bomb.truncated, true); assert.ok(process.memoryUsage().rss - rss0 < 150 * 1024 * 1024, 'a 200 MB gzip bomb never fully expanded in memory');
});

// ---------- redaction ----------
test('evidence never contains identity secrets, auth headers, cookies or token-like strings; header injection refused', async () => {
  const c = client({ isApprovedHost: () => true });
  const { evidence } = await c.send({ method: 'GET', url: 'http://other.test:5992/echo?access_token=SECRET-IN-URL-999', headers: {}, endpointId: 'x' }, { name: 'alice', kind: 'bearer', value: TOKENS.alice });
  const text = JSON.stringify(evidence);
  for (const s of [TOKENS.alice, 'SECRET-IN-URL-999', 'SERVER-SESSION-123']) assert.ok(!text.includes(s), s);
  assert.equal(evidence.request.identity, 'alice');
  const basic = await c.send({ method: 'GET', url: 'http://other.test:5992/echo', headers: {}, endpointId: 'x' }, { name: 'b', kind: 'basic', value: 'user:hunter2-password' });
  assert.ok(!JSON.stringify(basic.evidence).includes('hunter2-password') && !JSON.stringify(basic.evidence).includes(Buffer.from('user:hunter2-password').toString('base64')));
  // a secret with no token-like shape, echoed back in the response body: only registration can catch it
  const plain = await c.send({ method: 'GET', url: 'http://other.test:5992/echo', headers: {}, endpointId: 'x' }, { name: 't', kind: 'header', header: 'X-Tenant', value: 'MyOrgSecretValue' });
  assert.ok(!JSON.stringify(plain.evidence).includes('MyOrgSecretValue'), 'identity value redacted from the echoed body');
  assert.deepEqual(ApiClient.authHeaders({ name: 'x', kind: 'bearer', value: 'a\r\nX-Evil: 1' }), {});
  assert.deepEqual(ApiClient.authHeaders({ name: 'x', kind: 'header', header: 'Host', value: 'evil' }), {});
  assert.deepEqual(ApiClient.authHeaders({ name: 'x', kind: 'header', header: 'X-Api-Key', value: 'k' }), { 'x-api-key': 'k' });
});
