/** Phase 9 step 5: instruction failures always fail the verdict; run page shows the steps; PR line; CI prints failed steps. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { compareWithBaseline, decide } from '../src/visual/compare.js';
import { commentBody } from '../src/codehost/core.js';
import { Worker } from '../src/runs/worker.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('PR comment: instructions line with counts only (no step text)', () => {
  const b = commentBody(s => '`' + s + '`', 'x', [], false, 'https://app/r', [{ status: 'passed' }, { status: 'failed', text: '@evil <b>' } as any, { status: 'error' }]);
  assert.match(b, /^\*\*Test instructions:\*\* 1 of 3 steps passed, 1 failed, 1 couldn't run$/m); assert.ok(!b.includes('@evil'));
});

test('verdict: a failed instruction step fails the first run, later runs, and can\'t be accepted away; never in the behaviour baseline', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('v@x.io'); const org = (await t.as(u).post('/orgs', { name: 'V' })).json().id;
  const uid = (await t.db.query(`select id from users where email = 'v@x.io'`)).rows[0].id;
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W','{}') returning id`, [org])).rows[0].id;
  const mk = async (fail: boolean, pages = ['http://x/']) => {
    const id = (await t.db.query(`insert into runs (org_id, target_url, config, summary, project_id, status, finished_at) values ($1,'http://x/','{}',$2,$3,'passed',now()) returning id`, [org, { visualShots: [], pagesVisited: pages }, pid])).rows[0].id;
    if (fail) await t.db.query(`insert into findings (run_id, org_id, severity, type, url, message) values ($1,$2,'major','journey','http://x/','[instructions] Step 3 failed: Check: total — wrong')`, [id, org]);
    return { id, v: await compareWithBaseline(t.db as any, t.outRoot, id, org, pid) };
  };
  assert.equal((await mk(true)).v, 'regressions', 'first run with a failed step is not "baseline created"');
  assert.equal((await mk(false)).v, 'pass', 'a failed step never entered the baseline');
  const r = await (async () => { const x = await mk(true); return x; })();
  await t.db.query(`insert into findings (run_id, org_id, severity, type, url, message) values ($1,$2,'major','console-error','http://x/','TypeError: boom')`, [r.id, org]);
  await t.db.query(`delete from run_diffs where run_id = $1`, [r.id]);
  r.v = await compareWithBaseline(t.db as any, t.outRoot, r.id, org, pid);   // now there is also an acceptable behaviour change
  assert.equal(r.v, 'regressions');
  assert.equal(await decide(t.db as any, t.outRoot, org, r.id, 'behaviour', uid, 'accepted'), 'ok');
  assert.equal((await t.db.query(`select verdict from runs where id = $1`, [r.id])).rows[0].verdict, 'regressions', 'accepting other changes does not hide the failed step');
  const beh = (await t.db.query(`select data from baseline_items where project_id = $1 and key = 'behaviour'`, [pid])).rows[0].data;
  assert.ok(!JSON.stringify(beh).includes('instructions'));
});

test('E2E: project instructions run via the worker → run page shows steps + screenshots → CI script prints the failed step and exits 1', { ...needsPg, ...nonRoot }, async () => {
  const { inProcessExecutor } = await import('../src/runs/executors.js');
  const site = http.createServer((_q, s) => { s.setHeader('content-type', 'text/html; charset=utf-8'); s.end('<!doctype html><html lang="en"><title>Shop</title><body><h1>Shop</h1><button onclick="document.getElementById(\'t\').textContent=\'Total: ₹1,499\'">Add to cart</button><p id="t"></p></body></html>'); });
  await new Promise<void>(r => site.listen(6110, '127.0.0.1', r));
  const port = 4983, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('j@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'Shop', config: { url: 'http://127.0.0.1:6110/', maxPages: 1, a11y: false,
      instructions: 'Add to cart and check the total is ₹1,299',
      plan: [{ action: 'goto', url: '/' }, { action: 'click', target: 'the "Add to cart" button' }, { action: 'check', expect: 'the page shows "Total: ₹1,299"' }] } })).json().id;
    const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json(); const k = key.key ?? key.token ?? key.secret;
    const ci = new Promise<{ code: number | null; out: string }>(res => { const p = spawn(process.execPath, ['integrations/github-action/testpilot-ci.mjs', '--project', pid, '--timeout', '200'], { env: { ...process.env, TESTPILOT_URL: base, TESTPILOT_KEY: k } });
      let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); p.on('close', code => res({ code, out })); });
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
    for (let i = 0; i < 40 && !(await t.db.query(`select 1 from runs where project_id = $1`, [pid])).rows[0]; i++) await new Promise(r => setTimeout(r, 250));
    await w.runOnce();
    const c = await ci;
    assert.equal(c.code, 1, c.out); assert.match(c.out, /instructions step 3 FAILED: Check: the page shows "Total: ₹1,299" — "Total: ₹1,299" is not on the page/);
    const run = (await t.db.query(`select id, verdict from runs where project_id = $1`, [pid])).rows[0];
    assert.equal(run.verdict, 'regressions', 'first project run, but the failed step still fails it');
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage(); await page.goto(`${base}/app/orgs/${org}/runs/${run.id}`);
    await page.locator('#journey-summary').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#journey-summary').innerText(), "2 passed, 1 failed, 0 couldn't run, 0 skipped");
    assert.match(await page.locator('#journey li.j-failed').innerText(), /✘ failed[\s\S]*"Total: ₹1,299" is not on the page/);
    await page.locator('#journey img.thumb').first().waitFor();
    assert.ok(await page.locator('#journey img.thumb').evaluateAll(imgs => imgs.length === 3 && imgs.every((i: any) => i.complete && i.naturalWidth > 0)), 'step screenshots load');
  } finally { await browser.close(); await t.app.close(); site.close(); }
});
