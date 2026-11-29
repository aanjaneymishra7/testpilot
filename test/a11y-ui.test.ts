/** Phase 7 step 5: config defaults, PR line, and the dashboard flow (Accessibility section, review accept, trend). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { commentBody } from '../src/codehost/core.js';
import { Worker } from '../src/runs/worker.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('PR comment: one accessibility line with counts only (issue text never included)', () => {
  const body = commentBody(s => '`' + s + '`', '2 regression(s) to review', [{ key: 'desktop /x', kind: 'screenshot', status: 'changed' },
    { key: 'a11y', kind: 'a11y', status: 'regressed', details: { newIssues: ['|image-alt|/@evil', '[pixel-8-portrait]|label|/b'] } }], false, 'https://app/x');
  assert.match(body, /^\*\*Accessibility:\*\* 2 new issues$/m);
  assert.ok(!body.includes('@evil') && !body.includes('image-alt'), body);
  assert.ok(!/pages & findings/.test(body), 'not listed as a generic change');
});

test('projects: a11y on by default for new projects; a11y:false turns it off; existing projects untouched', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('d@x.io'); const org = (await t.as(u).post('/orgs', { name: 'D' })).json().id;
  const mk = (config: object) => t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:9/', maxPages: 1, ...config } });
  assert.deepEqual((await mk({})).json().config.a11y, {});
  assert.equal((await mk({ a11y: false })).json().config.a11y, undefined);
  assert.deepEqual((await mk({ a11y: { level: 'A', ignoreRules: ['color-contrast'] } })).json().config.a11y, { level: 'A', ignoreRules: ['color-contrast'] });
  assert.equal((await mk({ a11y: { level: 'AAA' } })).statusCode, 400);
  const old = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'Old',$2) returning id`, [org, { url: 'http://127.0.0.1:9/', maxPages: 1 }])).rows[0].id;
  const r = await t.as(u).patch(`/orgs/${org}/projects/${old}`, { name: 'Old', config: { url: 'http://127.0.0.1:9/', maxPages: 1 } });
  assert.equal(r.json().config.a11y, undefined, 'updating an existing project does not switch it on');
});

test('E2E in Chrome: Accessibility section, new issue in review → accept → pass, trend on the project page', { ...needsPg, ...nonRoot }, async () => {
  const http = await import('node:http'); const { inProcessExecutor } = await import('../src/runs/executors.js');
  let extra = '';
  const site = http.createServer((_q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<!doctype html><html lang="en"><head><title>Shop</title></head><body><main><h1>Shop</h1><img src="data:,">${extra}</main></body></html>`); });
  await new Promise<void>(r => site.listen(6093, '127.0.0.1', r));
  const port = 4978, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('ui@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'Shop', config: { url: 'http://127.0.0.1:6093/', maxPages: 1 } })).json().id;
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage(); page.on('dialog', d => d.accept());
    await page.goto(`${base}/app/orgs/${org}/projects/${pid}`);
    await page.click('button:has-text("Run now")'); await page.waitForURL(/\/runs\//); await w.runOnce();
    await page.locator('#a11y h3', { hasText: 'desktop' }).waitFor({ timeout: 30000 });
    assert.match(await page.locator('#a11y').innerText(), /\[image-alt\][\s\S]*WCAG[\s\S]*How to fix/);
    assert.match((await page.locator('#a11y a').first().getAttribute('href'))!, /^https:\/\/dequeuniversity\.com\//);
    extra = '<input type="text">'; await page.goto(`${base}/app/orgs/${org}/projects/${pid}`);
    await page.click('button:has-text("Run now")'); await page.waitForURL(/\/runs\//); await w.runOnce();
    await page.getByText('verdict: regressions').waitFor({ timeout: 30000 });
    await page.getByText(/^new: \|label\|\/$/).waitFor();
    await page.locator('#visual section', { hasText: 'a11y — regressed' }).locator('button:has-text("accept")').click();
    await page.locator('#visual section', { hasText: 'a11y — regressed' }).getByText(/^accepted by/).waitFor({ timeout: 10000 });
    // the new field also changed the screenshots: accept those too
    for (let i = 0; i < 10 && await page.locator('#visual button:has-text("accept")').count(); i++) { await page.locator('#visual button:has-text("accept")').first().click(); await page.waitForTimeout(300); }
    await page.getByText('verdict: pass').waitFor({ timeout: 10000 });
    await page.goto(`${base}/app/orgs/${org}/projects/${pid}`);
    await page.locator('#a11y-trend tr').nth(2).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#a11y-trend tr').count(), 3, 'header + 2 runs');
  } finally { await browser.close(); await t.app.close(); site.close(); }
});
