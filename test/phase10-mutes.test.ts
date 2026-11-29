/** Phase 10 step 5: ignore / mute rules. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { Worker, type Executor } from '../src/runs/worker.js';
import { matches, fingerprint } from '../src/visual/mutes.js';

test('matching: finding (numbers normalised), page, everywhere, type, expiry', () => {
  const f = { type: 'http-error', url: 'https://s.test/cart?x=1', message: 'GET /api/cart returned 500 after 1234 ms' };
  const fp = fingerprint(f);
  assert.equal(fingerprint({ ...f, message: 'GET /api/cart returned 500 after 87 ms' }), fp);
  assert.notEqual(fingerprint({ ...f, url: 'https://s.test/other' }), fp);
  const base = { type: 'http-error', path: '/cart?x=1', fingerprint: fp, expires_at: null };
  assert.ok(matches({ ...base, scope: 'finding' } as any, f));
  assert.ok(!matches({ ...base, scope: 'finding' } as any, { ...f, message: 'GET /api/other returned 500' }));
  assert.ok(matches({ ...base, scope: 'page' } as any, { ...f, message: 'anything' }));
  assert.ok(!matches({ ...base, scope: 'page' } as any, { ...f, url: 'https://s.test/' }));
  assert.ok(matches({ ...base, scope: 'everywhere', path: null } as any, { ...f, url: 'https://s.test/z' }));
  assert.ok(!matches({ ...base, scope: 'everywhere', path: null } as any, { ...f, type: 'a11y' }));
  assert.ok(!matches({ ...base, scope: 'everywhere', expires_at: new Date(Date.now() - 1000).toISOString() } as any, f), 'expired rule');
});

test('API + worker: rules validated, audited, org-scoped; muted findings stay visible but a run with only muted serious findings passes', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('m@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6540/', maxPages: 1, a11y: false } })).json();
  const base = `/orgs/${org}/projects/${p.id}/mutes`;
  const F = (o: object = {}) => ({ type: 'http-error', url: 'http://127.0.0.1:6540/cart', message: 'GET /api/cart returned 500', ...o });
  const ex = (findings: any[]): Executor => async (_c, run) => ({ ...run, status: findings.some(f => f.severity === 'major') ? 'failed' : 'passed', findings, pagesVisited: ['http://127.0.0.1:6540/'], requests: [], steps: [] } as any);
  const runWith = async (findings: any[]) => { const r = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json(); await new Worker(t.db, t.secretBox, { executor: ex(findings), outRoot: t.outRoot, heartbeatMs: 50 }).runOnce(); return (await t.as(u).get(`/orgs/${org}/runs/${r.id}`)).json(); };
  // a run before any rule: fails
  let r = await runWith([{ ...F(), severity: 'major' }]); assert.equal(r.status, 'failed');
  for (const bad of [{ scope: 'page', reason: '', finding: F() }, { scope: 'x', reason: 'ok reason', finding: F() }, { scope: 'page', reason: 'ok reason', finding: F({ type: 'Bad Type!' }) },
    { scope: 'page', reason: 'ok reason', finding: F(), expiresAt: new Date(Date.now() - 1000).toISOString() }, { scope: 'page', reason: 'ok reason', finding: F(), expiresAt: new Date(Date.now() + 400 * 864e5).toISOString() }]) {
    assert.equal((await t.as(u).post(base, bad)).statusCode, 400, JSON.stringify(bad).slice(0, 80));
  }
  const c = await t.as(u).post(base, { scope: 'page', reason: 'Known: cart API flaky on staging', finding: F() }); assert.equal(c.statusCode, 200, c.body);
  assert.equal(c.json().marked, 1, 'the existing finding of this project is marked muted');
  r = await runWith([{ ...F({ message: 'GET /api/cart returned 502' }), severity: 'major' }, { type: 'console-error', url: 'http://127.0.0.1:6540/', message: 'x is not defined', severity: 'minor' }]);
  assert.equal(r.status, 'passed', 'only serious finding is muted');
  assert.deepEqual(r.findings.map((f: any) => [f.type, !!f.muted_by]), [['http-error', true], ['console-error', false]]);
  r = await runWith([{ ...F({ url: 'http://127.0.0.1:6540/other' }), severity: 'major' }]); assert.equal(r.status, 'failed', 'other page is not muted');
  // isolation + audit + delete
  const o = await t.user('o@x.io'); const org2 = (await t.as(o).post('/orgs', { name: 'O2' })).json().id;
  assert.equal((await t.as(o).get(base)).statusCode, 404); assert.equal((await t.as(o).get(`/orgs/${org2}/projects/${p.id}/mutes`)).statusCode, 404);
  assert.equal((await t.as(o).post(`/orgs/${org2}/projects/${p.id}/mutes`, { scope: 'page', reason: 'sneaky one', finding: F() })).statusCode, 404);
  const id = c.json().id; assert.equal((await t.as(o).del(`/orgs/${org2}/projects/${p.id}/mutes/${id}`)).statusCode, 404);
  assert.equal((await t.as(u).del(`${base}/${id}`)).statusCode, 204);
  const audit = (await t.as(u).get(base + '/audit')).json().events;
  assert.deepEqual(audit.map((e: any) => [e.action, e.by, e.rule.reason]), [['deleted', 'm@x.io', 'Known: cart API flaky on staging'], ['created', 'm@x.io', 'Known: cart API flaky on staging']]);
  r = await runWith([{ ...F(), severity: 'major' }]); assert.equal(r.status, 'failed', 'rule removed: counts again');
  await t.app.close();
});
