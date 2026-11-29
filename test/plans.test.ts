/** Phase 4 step 5: plan device limits and the per-run screenshot cap, enforced before a run is queued (runs AND projects). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { checkRunSize } from '../src/orgs/plans.js';

const dev = (n: number, both = false) => ['iphone-se', 'iphone-14', 'pixel-7', 'pixel-8', 'galaxy-s23', 'ipad'].slice(0, n).map(id => ({ id, ...(both ? { orientations: ['portrait', 'landscape'] } : {}) }));

test('plans: size maths and limits', () => {
  assert.deepEqual(checkRunSize('free', { devices: dev(2) }, 10), { shots: 40, targets: 2, engines: 1 });   // (2 default viewports + 2) × 10
  assert.throws(() => checkRunSize('free', { devices: dev(3) }, 1), /free plan allows 2/);
  assert.equal(checkRunSize('team', { devices: dev(6, true) }, 1).targets, 12);
  assert.throws(() => checkRunSize('team', { devices: dev(6, true) }, 20), /up to 280 screenshots/);
  assert.throws(() => checkRunSize('pro', { devices: [{ id: 'nokia' }] }, 1), /unknown device/);
  assert.deepEqual(checkRunSize('free', undefined, 100), { shots: 0, targets: 0, engines: 1 });
  // Phase 5: engines multiply the crawl; Firefox takes no device shots; extra engines need pro/team
  assert.throws(() => checkRunSize('free', { engines: ['webkit'] }, 1), /needs the pro or team plan/);
  assert.doesNotThrow(() => checkRunSize('free', { engines: ['chromium'] }, 1), 'chromium alone is fine on free');
  assert.deepEqual(checkRunSize('pro', { devices: dev(2), engines: ['chromium', 'webkit', 'firefox', 'webkit'] as any }, 5), { shots: 4 * 5 + 4 * 5 + 2 * 5, targets: 2, engines: 3 });
  assert.throws(() => checkRunSize('team', { devices: dev(2), engines: ['webkit', 'firefox'] as any }, 20), /up to 200 screenshots.*3 engine/);
  assert.deepEqual(checkRunSize('pro', { engines: ['safari', 'firefox'] as any }, 1).engines, 2, 'unknown names ignored here (rejected by the API schema)');
});

test('plans: API rejects over-plan / over-cap runs and projects before anything is queued; upgrade lifts it', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('p@x.io'); const org = (await t.as(u).post('/orgs', { name: 'P' })).json().id;
  const run = (body: object) => t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:9/', ...body });
  let r = await run({ maxPages: 2, visual: { devices: dev(3) } });
  assert.equal(r.statusCode, 403); assert.equal(r.json().error, 'plan_limit');
  r = await run({ maxPages: 100, visual: { devices: dev(2) } });
  assert.equal(r.statusCode, 400); assert.equal(r.json().error, 'run_too_big');
  r = await run({ maxPages: 2, visual: { devices: [{ id: '../../etc' }] } });
  assert.equal(r.statusCode, 400);
  const p = await t.as(u).post(`/orgs/${org}/projects`, { name: 'W', config: { url: 'http://127.0.0.1:9/', maxPages: 2, visual: { devices: dev(4) } } });
  assert.equal(p.statusCode, 403, p.body);
  assert.equal((await t.db.query(`select count(*)::int n from runs`)).rows[0].n, 0, 'nothing queued');
  await t.db.query(`update orgs set plan = 'pro' where id = $1`, [org]);
  assert.equal((await run({ maxPages: 2, visual: { devices: dev(3) } })).statusCode, 202);
  const ok = await t.as(u).post(`/orgs/${org}/projects`, { name: 'W', config: { url: 'http://127.0.0.1:9/', maxPages: 2, visual: { devices: dev(4), extra: 1 } } });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.deepEqual(ok.json().config.visual.devices.map((d: any) => d.id), dev(4).map(d => d.id), 'devices kept in project config');
});
