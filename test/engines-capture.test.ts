/** Phase 5 step 2: per-engine screenshot keys, devices only where supported, unavailable/broken engines skipped safely,
 *  baselines of an engine that didn't run never become "missing". (Real Firefox/WebKit are verified by scripts/verify-engines.ts.) */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import { mkdtempSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import { enginePrefix, engineSupportsDevices } from '../src/visual/capture.js';
import { engineFingerprint } from '../src/engine/engines.js';
import { executeRun, newRun } from '../src/engine/run.js';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { compareWithBaseline } from '../src/visual/compare.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

function fakeVerifiedFirefox() {   // a "verified" build that can't actually start: exercises the failure path
  const dir = mkdtempSync(join(tmpdir(), 'ff-')); const rec = mkdtempSync(join(tmpdir(), 'ffrec-')); const exe = join(dir, 'firefox'); writeFileSync(exe, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.FIREFOX_PATH = exe; process.env.TESTPILOT_ENGINES_VERIFIED = join(rec, 'v.json');
  writeFileSync(process.env.TESTPILOT_ENGINES_VERIFIED, JSON.stringify({ firefox: { ...engineFingerprint('firefox')!, passed: true } }));
  chmodSync(process.env.TESTPILOT_ENGINES_VERIFIED, 0o644);   // the gate refuses a record others could write
  return () => { delete process.env.FIREFOX_PATH; delete process.env.TESTPILOT_ENGINES_VERIFIED; };
}

test('engines: key prefix + device support', () => {
  assert.equal(enginePrefix(undefined), ''); assert.equal(enginePrefix('chromium'), ''); assert.equal(enginePrefix('webkit'), 'webkit:');
  assert.equal(engineSupportsDevices('firefox'), false); assert.equal(engineSupportsDevices('webkit'), true);
});

test('engines: a run asking for a disabled engine and a broken engine still captures Chromium; both are reported, nothing crashes', nonRoot, async () => {
  const srv = http.createServer((_q, s) => { s.setHeader('content-type', 'text/html'); s.end('<!doctype html><meta name="viewport" content="width=device-width"><h1>x</h1>'); });
  await new Promise<void>(r => srv.listen(6075, '127.0.0.1', r));
  const undo = fakeVerifiedFirefox();
  try {
    const run = await executeRun({ url: 'http://127.0.0.1:6075/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-eng',
      visual: { viewports: [{ name: 'desktop', width: 1280, height: 800 }], devices: [{ id: 'pixel-8' }], engines: ['chromium', 'webkit', 'firefox'] } } as any, newRun());
    assert.notEqual(run.status, 'error', run.error);
    assert.ok(run.findings.some(f => f.severity === 'major' && /firefox run did not complete/.test(f.message)), 'round 20: a crashed (verified) engine is a major finding');
    assert.equal(run.engineRuns!.firefox.skipped, undefined); assert.equal(run.engineRuns!.webkit.skipped, true);
    assert.deepEqual(run.visualShots!.map(s => s.key).sort(), ['desktop /', 'pixel-8-portrait /'], 'Chromium keys unprefixed (old baselines still match)');
    assert.match(run.engineRuns!.webkit.error!, /not installed|disabled/);
    assert.ok(run.engineRuns!.firefox.error, 'broken firefox launch recorded: ' + JSON.stringify(run.engineRuns!.firefox));
    assert.ok(run.findings.some(f => /webkit skipped/.test(f.message)));
  } finally { undo(); srv.close(); }
});

test('engines: API refuses engines not enabled on this server; baselines of an engine that did not run are not "missing"', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('e@x.io'); const org = (await t.as(u).post('/orgs', { name: 'E' })).json().id;
  let r = await t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:9/', maxPages: 1, visual: { engines: ['webkit'] } });
  assert.equal(r.statusCode, 400); assert.equal(r.json().error, 'engine_unavailable');
  r = await t.as(u).post(`/orgs/${org}/projects`, { name: 'W', config: { url: 'http://127.0.0.1:9/', maxPages: 1, visual: { engines: ['firefox'] } } });
  assert.equal(r.statusCode, 400, r.body);
  assert.deepEqual((await t.as(u).get(`/orgs/${org}/devices`)).json().engines, ['chromium']);
  const undo = fakeVerifiedFirefox();
  try {
    const ff = () => t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:9/', maxPages: 1, visual: { engines: ['firefox'] } });
    const r1 = await ff(); assert.equal(r1.statusCode, 403); assert.equal(r1.json().error, 'plan_limit', 'free plan: Chromium only');
    await t.db.query(`update orgs set plan = 'pro' where id = $1`, [org]);
    assert.equal((await ff()).statusCode, 202, 'verified engine accepted on pro');
  }
  finally { undo(); }

  const out = t.outRoot; const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W','{}') returning id`, [org])).rows[0].id;
  const png = PNG.sync.write(new PNG({ width: 10, height: 10 })); let n = 0;
  const mk = async (visual: object, keys: string[], engineRuns?: object) => {
    const id = (await t.db.query(`select gen_random_uuid() id`)).rows[0].id;
    const shots = keys.map(k => { const file = `visual/${(++n).toString(16).padStart(24, '0')}.png`; mkdirSync(join(out, id, 'visual'), { recursive: true }); writeFileSync(join(out, id, file), png); return { key: k, file, viewport: k.split(' ')[0], path: '/', width: 10, height: 10 }; });
    await t.db.query(`insert into runs (id, org_id, target_url, config, summary, project_id, status, finished_at) values ($1,$2,'http://x/',$3,$4,$5,'passed',now())`,
      [id, org, { url: 'http://x/', visual }, { visualShots: shots, pagesVisited: ['http://x/'], ...(engineRuns ? { engineRuns } : {}) }, pid]);
    return compareWithBaseline(t.db as any, out, id, org, pid);
  };
  const v = { viewports: [{ name: 'desktop', width: 1280, height: 800 }], devices: [{ id: 'pixel-8' }], engines: ['chromium', 'webkit', 'firefox'] };
  assert.equal(await mk(v, ['desktop /', 'pixel-8-portrait /', 'webkit:desktop /', 'webkit:pixel-8-portrait /', 'firefox:desktop /'], { webkit: { pagesVisited: [], findings: [] }, firefox: { pagesVisited: [], findings: [] } }), 'no-baseline');
  assert.equal(await mk(v, ['desktop /', 'pixel-8-portrait /'], { webkit: { pagesVisited: [], findings: [], error: 'disabled', skipped: true }, firefox: { pagesVisited: [], findings: [], error: 'disabled', skipped: true } }), 'pass', 'engines refused by the gate: not missing');
  assert.equal(await mk(v, ['desktop /', 'pixel-8-portrait /', 'webkit:desktop /', 'webkit:pixel-8-portrait /'], { webkit: { pagesVisited: [], findings: [] }, firefox: { pagesVisited: [], findings: [], error: 'Timeout 30000ms exceeded' } }), 'regressions', 'round 20: firefox CRASHED part-way: its baselines are still missing');
  assert.equal(await mk(v, ['desktop /', 'pixel-8-portrait /', 'webkit:desktop /', 'firefox:desktop /'], { webkit: { pagesVisited: [], findings: [] }, firefox: { pagesVisited: [], findings: [] } }), 'regressions', 'webkit ran but its device shot is gone: caught');
});
