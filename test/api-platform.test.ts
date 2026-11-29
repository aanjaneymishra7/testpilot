/** Phase 2B step 7: specs + API runs through the platform (queue, worker, files, isolation, secrets). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { Worker } from '../src/runs/worker.js';
import { inProcessExecutor } from '../src/runs/executors.js';
import { startStandinApi, standinSpec, TOKENS } from './fixtures/standin-api.js';

const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
const txt = new Map<string, string[]>();
const deps = { guard, domainDeps: { guard, resolveTxt: async (n: string) => { const v = txt.get(n); if (!v) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return v.map(x => [x]); } } };
let api: Awaited<ReturnType<typeof startStandinApi>>;
before(async () => { api = await startStandinApi(6011, '127.0.0.2', { vulnerable: true }); });
after(async () => { await api.close(); });
const TARGET = 'http://shop-api.test:6011';
const ids = [{ name: 'alice', kind: 'bearer', value: TOKENS.alice }, { name: 'bob', kind: 'bearer', value: TOKENS.bob }];

async function setup() {
  const t = await platform(deps as any);
  const u = await t.user('ann@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id as string;
  const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'k' })).json().key as string;
  const v1 = (m: string, url: string, payload?: any, k = key) => t.app.inject({ method: m as any, url, payload, headers: { authorization: `Bearer ${k}`, ...(payload ? { 'content-type': 'application/json' } : {}) } });
  const spec = (await v1('POST', '/v1/api-specs', { name: 'Shop', spec: JSON.stringify(standinSpec(TARGET)) })).json();
  const work = () => new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, apiGuard: guard, verifiedHosts: o => t.domains.verifiedHosts(o), approve: (o, url) => t.domains.approvedForActive(o, url) }).runOnce();
  return { t, u, org, key, v1, spec, work };
}

test('specs: upload, list, endpoints, bad specs refused clearly, delete', needsPg, async () => {
  const { t, u, org, v1, spec } = await setup();
  assert.equal(spec.endpointCount, 9); assert.equal(spec.format, 'openapi3');
  assert.equal((await t.as(u).get(`/orgs/${org}/api-specs`)).json().length, 1);
  assert.ok((await v1('GET', `/v1/api-specs/${spec.id}`)).json().endpoints.some((e: any) => e.id === 'GET /api/users/{id}'));
  for (const s of ['nope', '{"swagger":"1.0"}', 'x'.repeat(5_300_000)]) assert.ok([400, 413].includes((await v1('POST', '/v1/api-specs', { name: 'x', spec: s })).statusCode));
  assert.equal((await v1('DELETE', `/v1/api-specs/${spec.id}`)).statusCode, 204);
});

test('read-only API run end to end: findings with evidence, report + Postman files, no secrets anywhere, no writes sent', needsPg, async () => {
  const { t, v1, spec, work } = await setup();
  const n0 = api.hits.length;
  const r = await v1('POST', '/v1/runs', { kind: 'api', url: TARGET, specId: spec.id, identities: ids });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(await work(), true);
  const d = (await v1('GET', `/v1/runs/${r.json().id}`)).json();
  assert.equal(d.kind, 'api'); assert.equal(d.status, 'failed', d.error);
  assert.ok(d.findings.some((f: any) => /passwordHash/.test(f.message) && f.details?.requests?.length));
  assert.ok(d.findings.some((f: any) => /Read-only run/.test(f.message)));
  assert.deepEqual(d.files.map((f: any) => f.name).sort(), ['TestPilot-report.html', 'TestPilot-report.pdf', 'api-findings.json', 'api-regression.postman.json', 'api-report.md']);
  assert.ok(api.hits.slice(n0).every(h => h.method === 'GET'), 'read-only');
  const row = (await t.db.query('select config, secrets_enc from runs where id = $1', [r.json().id])).rows[0];
  assert.equal(row.secrets_enc, null);
  const dir = join(t.outRoot, r.json().id);
  const everything = JSON.stringify(row.config) + JSON.stringify(d) + readdirSync(dir).map(f => readFileSync(join(dir, f), 'utf8')).join('');
  for (const tok of Object.values(TOKENS)) assert.ok(!everything.includes(tok), 'token leaked');
  assert.match(readFileSync(join(dir, 'api-regression.postman.json'), 'utf8'), /\{\{token\}\}/);
});

test('active API run needs a verified domain; then authz/fuzz/mass-assignment run', needsPg, async () => {
  const { t, u, org, v1, spec, work } = await setup();
  const body = { kind: 'api', url: TARGET, specId: spec.id, identities: ids, aggressive: true };
  assert.equal((await v1('POST', '/v1/runs', body)).statusCode, 403);
  assert.equal((await v1('POST', '/v1/runs', { ...body, aggressive: false, rateLimitProbe: true })).statusCode, 400);
  const d = (await t.as(u).post(`/orgs/${org}/domains`, { host: 'shop-api.test' })).json();
  txt.set('_testpilot-verify.shop-api.test', [d.instructions.dns.value]); await t.as(u).post(`/orgs/${org}/domains/${d.id}/verify`);
  const r = await v1('POST', '/v1/runs', body); assert.equal(r.statusCode, 202, r.body);
  await work();
  const f = (await v1('GET', `/v1/runs/${r.json().id}`)).json().findings.map((x: any) => x.type);
  for (const ty of ['api-authz', 'api-injection', 'api-mass-assignment']) assert.ok(f.includes(ty), ty);
});

test('bad identities refused; ISOLATION: another org can\'t see, delete or use the spec', needsPg, async () => {
  const { t, v1, spec } = await setup();
  for (const bad of [[{ name: 'a', kind: 'bearer', value: 'x\r\nX-Evil: 1' }], [{ name: 'a', kind: 'header', value: 'v' }], [ids[0], ids[0]], Array(6).fill(0).map((_, i) => ({ name: 'u' + i, kind: 'none' }))])
    assert.equal((await v1('POST', '/v1/runs', { kind: 'api', url: TARGET, specId: spec.id, identities: bad })).statusCode, 400);
  const b = await t.user('b@x.io'); const B = (await t.as(b).post('/orgs', { name: 'B' })).json().id;
  const kb = (await t.as(b).post(`/orgs/${B}/keys`, { name: 'k' })).json().key;
  assert.equal((await v1('GET', `/v1/api-specs/${spec.id}`, undefined, kb)).statusCode, 404);
  assert.equal((await v1('DELETE', `/v1/api-specs/${spec.id}`, undefined, kb)).statusCode, 404);
  assert.equal((await v1('POST', '/v1/runs', { kind: 'api', url: TARGET, specId: spec.id }, kb)).statusCode, 404);
  assert.deepEqual((await v1('GET', '/v1/api-specs', undefined, kb)).json(), []);
});
