/** Phase 4 step 6: device list endpoints; removing a device never turns its old baselines into "missing" regressions. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
import { PNG } from 'pngjs';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { compareWithBaseline } from '../src/visual/compare.js';

test('devices API + baselines of devices not in this run are not "missing"', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('d@x.io'); const org = (await t.as(u).post('/orgs', { name: 'D' })).json().id;
  const r = await t.as(u).get(`/orgs/${org}/devices`);
  assert.equal(r.statusCode, 200); assert.ok(r.json().devices.some((d: any) => d.id === 'pixel-8')); assert.equal(r.json().plan, 'free');
  assert.equal((await t.app.inject({ method: 'GET', url: '/v1/devices' })).statusCode, 401);
  const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json();
  const v1 = await t.app.inject({ method: 'GET', url: '/v1/devices', headers: { authorization: `Bearer ${key.key ?? key.token ?? key.secret}` } });
  assert.equal(v1.statusCode, 200, v1.body); assert.equal(v1.json().devices.length, 8);

  const out = (t as any).outRoot ?? (t as any).o?.outRoot ?? '/tmp/tp-out';
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W','{}') returning id`, [org])).rows[0].id;
  const png = PNG.sync.write(Object.assign(new PNG({ width: 10, height: 10 }), {}));
  let n = 0;
  const mkRun = async (visual: object, keys: string[]) => {
    const id = (await t.db.query(`select gen_random_uuid() id`)).rows[0].id;
    const shots = keys.map(k => { const file = `visual/${(++n).toString(16).padStart(24, '0')}.png`; mkdirSync(join(out, id, 'visual'), { recursive: true }); writeFileSync(join(out, id, file), png); return { key: k, file, viewport: k.split(' ')[0], path: '/', width: 10, height: 10 }; });
    await t.db.query(`insert into runs (id, org_id, target_url, config, summary, project_id, status, finished_at) values ($1,$2,'http://127.0.0.1:9/',$3,$4,$5,'passed',now())`,
      [id, org, { url: 'http://127.0.0.1:9/', visual }, { visualShots: shots, pagesVisited: ['http://127.0.0.1:9/'] }, pid]);
    return compareWithBaseline(t.db as any, out, id, org, pid);
  };
  const desk = [{ name: 'desktop', width: 1280, height: 800 }];
  assert.equal(await mkRun({ viewports: desk, devices: [{ id: 'pixel-8' }] }, ['desktop /', 'pixel-8-portrait /']), 'no-baseline');
  assert.equal(await mkRun({ viewports: desk }, ['desktop /']), 'pass', 'pixel-8 removed from the project: not a regression');
  assert.equal(await mkRun({ viewports: desk, devices: [{ id: 'pixel-8' }] }, ['desktop /']), 'regressions', 'pixel-8 configured but its shot is gone: still caught');
});
