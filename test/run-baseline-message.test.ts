/** SCOPE-20 bug 1: a project's first run with failed tests said "No changes against the baseline." in green.
 *  The comparison panel now words the four cases differently, and the run API says whether the run created the baseline. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('run page: the baseline message matches what happened', { ...needsPg, ...nonRoot }, async () => {
  const port = 4996; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('base@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6507/', maxPages: 1 } })).json();
  // a finished run of this project: verdict, failed tests, and whether it created the baseline
  const run = async (verdict: string, failedTests: number, seeded: boolean) => {
    const id = (await t.db.query(`INSERT INTO runs (org_id, project_id, target_url, config, status, verdict, created_at, started_at, finished_at)
      VALUES ($1, $2, 'http://127.0.0.1:6507/', '{}', $3, $4, now(), now(), now()) RETURNING id`, [org, p.id, failedTests ? 'failed' : 'passed', verdict])).rows[0].id;
    for (let i = 0; i < failedTests; i++) await t.db.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1, $2, 'major', 'journey', 'http://127.0.0.1:6507/', $3)`, [id, org, `[Checkout] step ${i + 1} failed`]);
    if (seeded) await t.db.query(`INSERT INTO baseline_history (project_id, org_id, key, action, run_id) VALUES ($1, $2, '*', 'seeded', $3)`, [p.id, org, id]);
    return id as string;
  };
  const firstFailed = await run('regressions', 2, true);
  const firstClean = await run('no-baseline', 0, true);
  const laterFailed = await run('regressions', 1, false);
  const laterClean = await run('pass', 0, false);

  assert.equal((await t.as(u).get(`/orgs/${org}/runs/${firstFailed}`)).json().baseline_seeded, true);
  assert.equal((await t.as(u).get(`/orgs/${org}/runs/${laterFailed}`)).json().baseline_seeded, false);

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext(); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage();
    const panel = async (runId: string) => { await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/runs/${runId}`); const m = page.locator('#visual .msg'); await m.waitFor(); return { text: (await m.textContent())!.trim(), cls: (await m.getAttribute('class'))! }; };

    let m = await panel(firstFailed);
    assert.equal(m.text, 'First run: this is now the baseline. 2 tests failed: see Findings above.'); assert.match(m.cls, /warn/);
    m = await panel(firstClean);
    assert.equal(m.text, 'First run: this is now the baseline.'); assert.doesNotMatch(m.cls, /ok|warn/);
    m = await panel(laterFailed);
    assert.equal(m.text, 'No visual changes, but 1 test failed, so this run counts as having regressions. See Findings above.'); assert.match(m.cls, /warn/);
    m = await panel(laterClean);
    assert.equal(m.text, 'No changes against the baseline.'); assert.match(m.cls, /\bok\b/);
  } finally { await browser.close(); await t.app.close(); }
});
