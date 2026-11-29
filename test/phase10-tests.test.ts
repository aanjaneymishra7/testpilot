/** Phase 10 step 1: named tests (several plans per project), step editor in the dashboard. Local fixture site only. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import { existsSync } from 'node:fs'; import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { executeRun, newRun } from '../src/engine/run.js';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const site = () => http.createServer((q, s) => { s.setHeader('content-type', 'text/html; charset=utf-8');
  s.end(`<!doctype html><html lang="en"><title>S</title><body><h1>Home</h1><a href="/b">B page</a><p id="c">Count: 0</p><button onclick="document.getElementById('c').textContent='Count: 1'">Add</button></body></html>`); });

test('engine: each named test runs from the start page with its own pass/fail; findings and screenshots are tagged', nonRoot, async () => {
  const s = site(); await new Promise<void>(r => s.listen(6501, '127.0.0.1', r));
  try {
    const r = await executeRun({ url: 'http://127.0.0.1:6501/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-p10', tests: [
      { name: 'Broken one', plan: [{ action: 'click', target: 'the "Add" button' }, { action: 'check', expect: 'the page shows "Count: 2"' }] },
      { name: 'Counter works', plan: [{ action: 'click', target: 'the "Add" button' }, { action: 'check', expect: 'the page shows "Count: 1"' }] }] } as any, newRun(), {});
    assert.deepEqual(r.journey!.map(x => [x.test, x.status]), [['Broken one', 'passed'], ['Broken one', 'failed'], ['Counter works', 'passed'], ['Counter works', 'passed']],
      'the 2nd test started from a fresh page (Count: 1, not 2)');
    const f = r.findings.filter(x => x.type === 'journey');
    assert.equal(f.length, 1); assert.match(f[0].message, /^\[test: Broken one\] \[instructions\] Step 2 failed/);
    assert.ok(existsSync(join('/tmp/tp-p10', r.id, 'journey', 't2-step-02.png')), 'per-test screenshot names');
  } finally { s.close(); }
});

test('API: tests are saved on the project, validated, and re-vetted when a run is created', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('t@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6502/', maxPages: 1 } })).json();
  const base = `/orgs/${org}/projects/${p.id}`;
  const good = [{ name: 'Login', plan: [{ action: 'goto', url: '/login' }, { action: 'type', target: 'the "Password" field', value: '{{password}}' }] }];
  let r = await t.as(u).patch(base, { name: 'P', config: { ...p.config, tests: good } }); assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual((await t.as(u).get(base)).json().config.tests, good);
  for (const bad of [[{ name: 'x\u0007', plan: [{ action: 'goto', url: '/' }] }], [{ name: '', plan: [{ action: 'goto', url: '/' }] }], Array.from({ length: 21 }, (_, i) => ({ name: 'n' + i, plan: [{ action: 'goto', url: '/' }] })), [{ name: 'a', plan: [] }], [{ name: 'a', plan: [{ action: 'goto', url: '/' }], extra: 1 }]]) {
    r = await t.as(u).patch(base, { name: 'P', config: { ...p.config, tests: bad } }); assert.equal(r.statusCode, 400, JSON.stringify(bad).slice(0, 80));
  }
  r = await t.as(u).patch(base, { name: 'P', config: { ...p.config, tests: [{ name: 'Evil', plan: [{ action: 'goto', url: 'https://evil.example/' }, { action: 'click', target: 'the "Delete account" button' }] }] } });
  assert.equal(r.statusCode, 200);
  const run = (await t.as(u).post(base + '/runs')).json();
  const cfg = (await t.db.query(`SELECT config FROM runs WHERE id = $1`, [run.id])).rows[0].config;
  assert.ok(cfg.tests[0].plan[0].blocked && /other sites are never opened/.test(cfg.tests[0].plan[0].blocked), 'off-site goto blocked at run creation');
  const other = await t.user('o@x.io'); assert.equal((await t.as(other).get(base)).statusCode, 404);
});

test('dashboard: create, edit as text, reorder and delete tests', { ...needsPg, ...nonRoot }, async () => {
  const port = 4991; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('ed@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6503/', maxPages: 1 } })).json();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext(); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/projects/${p.id}`);
    await page.click('#new-test'); await page.fill('input[name=test-name]', 'Checkout <b>x</b>');
    await page.click('#toggle-text');
    await page.fill('textarea[aria-label="Steps as text"]', 'goto /cart\nclick "Pay"\ntype "Email" = {{password}}\ncheck "Thanks"');
    await page.click('#toggle-text'); assert.equal(await page.locator('.step-row').count(), 4, 'text parsed into 4 rows');
    await page.click('#add-step'); await page.locator('.step-row').nth(4).locator('select').selectOption('wait'); await page.locator('.step-row').nth(4).locator('input').fill('Loaded');
    await page.click('#save-test'); await page.locator('#tests-table').waitFor();
    assert.equal(await page.locator('#tests-table strong').first().textContent(), 'Checkout <b>x</b>', 'name shown as text');
    const saved = (await t.as(u).get(`/orgs/${org}/projects/${p.id}`)).json().config.tests;
    assert.deepEqual(saved[0].plan, [{ action: 'goto', url: '/cart' }, { action: 'click', target: 'the "Pay"' }, { action: 'type', target: 'the "Email"', value: '{{password}}' }, { action: 'check', expect: '"Thanks"' }, { action: 'wait', expect: 'Loaded' }]);
    await page.click('#new-test'); await page.fill('input[name=test-name]', 'Second'); await page.click('#add-step'); await page.locator('.step-row input').fill('the "Home" link'); await page.click('#save-test');
    await page.locator('#tests-table tr:nth-child(2)').waitFor();
    await page.click('#tests-table tr:nth-child(2) button[aria-label="Move Second up"]'); await page.waitForTimeout(800);
    assert.deepEqual((await t.as(u).get(`/orgs/${org}/projects/${p.id}`)).json().config.tests.map((x: any) => x.name), ['Second', 'Checkout <b>x</b>']);
    await page.locator('#tests-table tr:nth-child(1) button.danger').click(); await page.click('#modal-ok'); await page.waitForTimeout(800);
    assert.deepEqual((await t.as(u).get(`/orgs/${org}/projects/${p.id}`)).json().config.tests.map((x: any) => x.name), ['Checkout <b>x</b>']);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});
