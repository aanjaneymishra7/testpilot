/** Round 14 (Phase 2 final review): bounded spec parsing threads; viewing never re-parses; override-value tricks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { importSpecOffThread, SpecBusyError } from '../src/api-testing/spec-thread.js';
import { ApiClient } from '../src/api-testing/client.js';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';

const big = () => { const paths: Record<string, any> = {}; for (let i = 0; i < 1900; i++) paths['/p' + i] = { get: { summary: 'x'.repeat(1500), responses: { 200: {} } } }; return JSON.stringify({ openapi: '3.0.0', info: { title: 'Big' }, paths }); };

test('#1 a flood of concurrent spec parses stays bounded: some get "busy", memory stays low, the process survives', async () => {
  const spec = big(); let peak = 0; const tick = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
  const res = await Promise.allSettled(Array.from({ length: 40 }, () => importSpecOffThread(spec)));
  clearInterval(tick);
  const busy = res.filter(r => r.status === 'rejected' && r.reason instanceof SpecBusyError).length;
  assert.ok(busy >= 25, `busy=${busy}`); assert.ok(res.some(r => r.status === 'fulfilled'));
  assert.ok(peak < 1.5 * 1024 ** 3, `peak RSS ${(peak / 1024 ** 2).toFixed(0)} MB (was ~5 GB / killed)`);
});

test('#1 viewing a stored spec never re-parses it (many concurrent views are instant)', needsPg, async () => {
  const t = await platform(); const u = await t.user('a@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
  const r = await t.app.inject({ method: 'POST', url: `/orgs/${org}/api-specs`, payload: { name: 'Big', spec: big() }, headers: { cookie: u.cookie, 'x-csrf-token': u.csrf, 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 201, r.body);
  const t0 = Date.now();
  const views = await Promise.all(Array.from({ length: 50 }, () => t.as(u).get(`/orgs/${org}/api-specs/${r.json().id}`)));
  assert.ok(views.every(v => v.statusCode === 200 && v.json().endpoints.length === 1900));
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('#2 override values that MENTION delete are deletes, however they are written', async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, s) => { hits.push(q.method + ' ' + q.url); s.end('{}'); }); await new Promise<void>(r => srv.listen(6041, '127.0.0.2', r));
  try {
    const c = new ApiClient({ targetUrl: 'http://api.test:6041', mode: 'active', guard: { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] } });
    for (const [h, url] of [[{ 'x-http-method-override': 'DELETE, GET' }, '/u/1'], [{ 'x-http-method-override': 'DELETE,POST' }, '/u/1'], [{ 'x-http-method-override': 'GET, DELETE' }, '/u/1'], [{ 'x-method-override': ' delete ' }, '/u/1'],
      [{ 'x-http-method': 'DELETE;x' }, '/u/1'], [{ 'x-http-method-override': '%44ELETE' }, '/u/1'], [{}, '/u/1?_method=DELETE,GET'], [{}, '/u/1?_method=GET&_method=DELETE']] as const)
      assert.equal(((await c.send({ method: 'POST', url: 'http://api.test:6041' + url, headers: h as any, endpointId: 'x' })).result as any).reason, 'delete_not_allowed', JSON.stringify([h, url]));
    assert.deepEqual(hits, []);
    assert.equal((await c.send({ method: 'POST', url: 'http://api.test:6041/u/1', headers: { 'x-http-method-override': 'PATCH' }, endpointId: 'x' })).result.ok, true);
  } finally { srv.close(); }
});

test('round 15: _method=DELETE in a form or JSON body is a delete too', async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, s) => { hits.push(q.method!); s.end('{}'); }); await new Promise<void>(r => srv.listen(6042, '127.0.0.2', r));
  try {
    const c = new ApiClient({ targetUrl: 'http://api.test:6042', mode: 'active', guard: { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] } });
    for (const body of ['_method=DELETE&id=1', 'id=1&_method=%44ELETE', '{"_method":"DELETE"}', "{'_method': 'delete'}", '{"a":1,"_method" : "Delete"}'])
      assert.equal(((await c.send({ method: 'POST', url: 'http://api.test:6042/u/1', headers: {}, body, endpointId: 'x' })).result as any).reason, 'delete_not_allowed', body);
    assert.deepEqual(hits, []);
    assert.equal((await c.send({ method: 'POST', url: 'http://api.test:6042/u/1', headers: {}, body: '{"name":"delete me later"}', endpointId: 'x' })).result.ok, true, 'ordinary text mentioning delete is fine');
  } finally { srv.close(); }
});

test('round 15: one org holds at most one parse slot; slots always come back (timeouts, failures)', async () => {
  const spec = big();
  const [a, b, other] = await Promise.allSettled([importSpecOffThread(spec, 10_000, 'org-a'), importSpecOffThread(spec, 10_000, 'org-a'), importSpecOffThread(spec, 10_000, 'org-b')]);
  assert.equal(a.status, 'fulfilled'); assert.ok(b.status === 'rejected' && b.reason instanceof SpecBusyError, 'same org: busy'); assert.equal(other.status, 'fulfilled', 'other orgs unaffected');
  for (let i = 0; i < 12; i++) await importSpecOffThread(spec, 1, 'org-c').catch(() => {});   // time out repeatedly
  await importSpecOffThread('not a spec', 10_000, 'org-c').catch(() => {});                    // and fail
  assert.equal((await importSpecOffThread(spec, 10_000, 'org-c')).endpoints.length, 1900, 'slots were all released');
});
