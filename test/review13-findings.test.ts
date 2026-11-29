/** Round 13 (Phase 2B review): YAML freeze, validator DoS, disguised deletes, secret leaks, stale verified hosts. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { importSpec } from '../src/api-testing/spec.js';
import { importSpecOffThread } from '../src/api-testing/spec-thread.js';
import { validate } from '../src/api-testing/validate.js';
import { ApiClient } from '../src/api-testing/client.js';

const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
const BASE = 'http://api.test:6031';
const hits: string[] = []; let echo = '';
let srv: http.Server;
before(async () => { srv = http.createServer((q, s) => { hits.push(`${q.method} ${q.url} ${q.headers['x-http-method-override'] ?? ''}`); s.setHeader('content-type', 'application/json'); s.end(echo); }); await new Promise<void>(r => srv.listen(6031, '127.0.0.2', r)); });
after(() => { srv.closeAllConnections(); srv.close(); });
const send = (c: ApiClient, method: string, path: string, headers: Record<string, string> = {}, id?: any) => c.send({ method, url: BASE + path, headers, endpointId: 'x' }, id);

test('#1 big YAML specs parse in linear time; platform parsing runs off the main thread with a time limit', async () => {
  const y = 'openapi: 3.0.0\ninfo: {}\npaths: {}\nx:\n' + Array.from({ length: 80_000 }, (_, i) => `  k${i}: 1`).join('\n');
  let t = Date.now(); importSpec(y); assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms (was ~49 s)`);
  assert.throws(() => importSpec('a: 1\n' + Array.from({ length: 1500 }, (_, i) => `k${i}: &a${i} 1`).join('\n')), /anchors/);
  let maxLag = 0; let last = Date.now(); const tick = setInterval(() => { maxLag = Math.max(maxLag, Date.now() - last - 10); last = Date.now(); }, 10);
  await importSpecOffThread(y);
  const m = await importSpecOffThread(JSON.stringify({ openapi: '3.0.0', info: {}, paths: { '/a': { get: { responses: {} } } } }));
  clearInterval(tick);
  assert.equal(m.endpoints.length, 1); assert.ok(maxLag < 300, `event loop blocked ${maxLag} ms`);
  t = Date.now(); await assert.rejects(importSpecOffThread('openapi: 3.0.0\npaths: {}\nx:\n' + Array.from({ length: 200_000 }, (_, i) => `  k${i}: 1`).join('\n'), 50), /longer than/);
  assert.ok(Date.now() - t < 2000, 'time limit enforced');
});

test('#2 validator: huge enums against huge responses stay fast (bounded work)', () => {
  const schema = { type: 'array', items: { enum: Array.from({ length: 20_000 }, (_, i) => 'v' + i) } };
  const t = Date.now(); validate(Array.from({ length: 100_000 }, (_, i) => 'x' + i), schema); validate({ deep: Array(100_000).fill({ a: 1 }) }, { type: 'object', properties: { deep: { type: 'array', items: { type: 'object', properties: { a: { enum: Array(20_000).fill(2) } } } } } });
  assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms (was 37 s)`);
  assert.deepEqual(validate('v5', { enum: ['v5'] }), []); assert.equal(validate('nope', { enum: ['v5'] }).length, 1);
});

test('#3/#5 no deletes without allowDelete: overrides on any method, encoded / double-encoded / synonym paths', async () => {
  const active = new ApiClient({ targetUrl: BASE, mode: 'active', guard }); const ro = new ApiClient({ targetUrl: BASE, mode: 'read-only', guard });
  hits.length = 0;
  for (const [m, p, h] of [['PATCH', '/users/7', { 'x-http-method-override': 'DELETE' }], ['PUT', '/files/7?_method=DELETE', {}], ['POST', '/x?_method=%44ELETE', {}],
    ['GET', '/items/1/%64elete', {}], ['GET', '/items/1/%2564elete', {}], ['GET', '/x/purge', {}], ['GET', '/x/erase', {}], ['GET', '/items/1/DeleteItem', {}], ['GET', '/x/remove_user', {}], ['GET', '/x?action=remove', {}]] as const)
    assert.equal(((await send(active, m, p, h as any)).result as any).reason, 'delete_not_allowed', `${m} ${p}`);
  assert.equal(((await send(ro, 'GET', '/items/1/%2564elete')).result as any).reason, 'read_only');
  assert.equal(((await send(ro, 'GET', '/items?_method=PATCH')).result as any).reason, 'read_only');
  assert.deepEqual(hits, [], 'nothing reached the API');
  assert.equal((await send(active, 'PATCH', '/users/7', {})).result.ok, true, 'plain updates still work in active mode');
  assert.equal((await send(new ApiClient({ targetUrl: BASE, mode: 'active', allowDelete: true, guard }), 'PATCH', '/u/1', { 'x-http-method-override': 'DELETE' })).result.ok, true);
});

test('#4 secrets: redacted before cutting; cookie values and basic-auth passwords redacted on their own', async () => {
  const c = new ApiClient({ targetUrl: BASE, mode: 'read-only', guard, evidenceBytes: 4096 });
  const tok = 'our-team-shared-pass-phrase';   // not token-shaped: only identity redaction can catch it
  echo = JSON.stringify({ pad: 'p'.repeat(4060), t: tok });   // the 4096-byte cut falls inside the token
  assert.ok(!JSON.stringify((await send(c, 'GET', '/a', {}, { name: 'a', kind: 'bearer', value: tok })).evidence).includes(tok.slice(0, 12)), 'token crossing the cut');
  echo = JSON.stringify({ sid: 'S3ssionValue-9f8e7d6c5b4a', pw: 'Hunter2-Correct-Horse' });
  const e1 = JSON.stringify((await send(c, 'GET', '/b', {}, { name: 'c', kind: 'cookie', value: 'sid=S3ssionValue-9f8e7d6c5b4a; theme=dark' })).evidence);
  const e2 = JSON.stringify((await send(c, 'GET', '/c', {}, { name: 'b', kind: 'basic', value: 'user:Hunter2-Correct-Horse' })).evidence);
  assert.ok(!e1.includes('S3ssionValue') && !e2.includes('Hunter2-Correct-Horse'));
});
