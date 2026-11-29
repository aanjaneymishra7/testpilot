/** Phase 7 step 4: accessibility baseline — existing issues don't fail; new ones do; accept/reject; fork runs can't accept or seed. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { compareWithBaseline, decide, a11ySnapshot } from '../src/visual/compare.js';

const A = (path: string, rule: string, tag = '', sev = 'major', n = 1) => ({ severity: sev, type: 'a11y', url: 'http://x' + path, message: `${tag ? tag + ' ' : ''}[${rule}] Something (${n} element${n > 1 ? 's' : ''})`, evidence: { rule } });

test('a11ySnapshot: tag + rule + page; element counts and other finding types ignored', () => {
  assert.deepEqual(a11ySnapshot([A('/', 'image-alt', '', 'major', 1), A('/', 'image-alt', '', 'major', 7), A('/b', 'label', '[pixel-8-portrait]', 'minor'), A('/', 'x', '', 'info'),
    { severity: 'major', type: 'console-error', url: 'http://x/', message: 'boom' }]), ['[pixel-8-portrait]|label|/b', '|image-alt|/']);
});

test('a11y baseline: seeded when turned on; new issue regresses; count drift does not; fixed → improved; accept; untrusted', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('a@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
  const uid = (await t.db.query(`select id from users where email = 'a@x.io'`)).rows[0].id;
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W','{}') returning id`, [org])).rows[0].id;
  const mk = async (fs: any[], o: { a11y?: boolean; untrusted?: boolean } = {}) => {
    const id = (await t.db.query(`insert into runs (org_id, target_url, config, summary, project_id, status, finished_at) values ($1,'http://x/',$2,$3,$4,'passed',now()) returning id`,
      [org, { url: 'http://x/', ...(o.a11y === false ? {} : { a11y: {} }), ...(o.untrusted ? { untrusted: true } : {}) }, { visualShots: [], pagesVisited: ['http://x/', 'http://x/b'] }, pid])).rows[0].id;
    for (const f of fs) await t.db.query(`insert into findings (run_id, org_id, severity, type, url, message, details) values ($1,$2,$3,$4,$5,$6,$7)`, [id, org, f.severity, f.type, f.url, f.message, f.evidence]);
    const v = await compareWithBaseline(t.db as any, t.outRoot, id, org, pid);
    return { id, v, a: (await t.db.query(`select status, details from run_diffs where run_id = $1 and key = 'a11y'`, [id])).rows[0] };
  };
  const debt = [A('/', 'image-alt'), A('/b', 'color-contrast', '', 'major', 4)];
  // project started before a11y was on: first a run without it, then a11y switched on
  assert.equal((await mk([], { a11y: false })).v, 'no-baseline');
  const u1 = await mk(debt, { untrusted: true });
  assert.deepEqual([u1.v, u1.a.status], ['pass', 'new'], 'a fork run cannot create the a11y baseline (and existing debt is not a regression)');
  const s = await mk(debt);
  assert.deepEqual([s.v, s.a.status, s.a.details.seeded], ['pass', 'unchanged', true], 'existing issues accepted as the starting point');
  assert.equal((await mk([A('/', 'image-alt', '', 'major', 9), A('/b', 'color-contrast')])).v, 'pass', 'same issues, other counts: still pass');
  const r = await mk([...debt, A('/b', 'label', '[pixel-8-portrait]')]);
  assert.deepEqual([r.v, r.a.status, r.a.details.newIssues], ['regressions', 'regressed', ['[pixel-8-portrait]|label|/b']]);
  const inc = await mk([...debt, { severity: 'minor', type: 'a11y', url: 'http://x/b', message: '[keyboard-incomplete] Keyboard check incomplete', evidence: { rule: 'keyboard-incomplete' } }]);
  assert.equal(inc.v, 'regressions', 'an incomplete audit is never a silent pass');
  // untrusted run with the new issue can't accept it
  const fork = await mk([...debt, A('/b', 'label', '[pixel-8-portrait]')], { untrusted: true });
  assert.equal(await decide(t.db as any, t.outRoot, org, fork.id, 'a11y', uid, 'accepted'), 'untrusted_run');
  // accept the trusted one: the new issue becomes part of the baseline, the run passes
  assert.equal(await decide(t.db as any, t.outRoot, org, r.id, 'a11y', uid, 'accepted'), 'ok');
  assert.equal((await t.db.query(`select verdict from runs where id = $1`, [r.id])).rows[0].verdict, 'pass');
  assert.equal((await mk([...debt, A('/b', 'label', '[pixel-8-portrait]')])).v, 'pass');
  const fixed = await mk([A('/', 'image-alt')]);
  assert.deepEqual([fixed.v, fixed.a.status, fixed.a.details.fixedIssues.length], ['pass', 'improved', 2]);
  assert.equal(await decide(t.db as any, t.outRoot, org, fixed.id, 'a11y', uid, 'accepted'), 'ok', 'improvements can be locked in');
  assert.equal((await mk(debt)).v, 'regressions', 'after locking in the fix, the old issues coming back is a regression');
  // behaviour baseline no longer contains a11y findings (no double counting)
  const beh = (await t.db.query(`select data from baseline_items where project_id = $1 and key = 'behaviour'`, [pid])).rows[0].data;
  assert.ok(!JSON.stringify(beh).includes('image-alt'));
});
