/** After an action (or a running run's automatic refresh) the page updates in place: no entrance animation, same
 *  scroll, keyboard focus stays on the control. Automatic refreshes also keep open/closed sections and unsaved text;
 *  after a save the form comes back empty. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

/** Counts entrance animations from now on. */
const watchEnter = (page: Page) => page.evaluate(() => { (window as any).__enter = 0;
  new MutationObserver(() => { if (document.getElementById('app')!.classList.contains('enter')) (window as any).__enter++; }).observe(document.getElementById('app')!, { attributes: true, attributeFilter: ['class'] }); });

test('quiet refresh: project schedule, members invite, and a running run keep focus and scroll, without flicker', { ...needsPg, ...nonRoot }, async () => {
  const port = 4994; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('quiet@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6505/', maxPages: 1 } })).json();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 600 } }); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    const B = `http://127.0.0.1:${port}`;

    // 1. project page: change the schedule with the keyboard
    await page.goto(`${B}/app/orgs/${org}/projects/${p.id}`); await page.locator('#schedule-every').waitFor();
    await page.locator('#schedule-every').scrollIntoViewIfNeeded(); await page.focus('#schedule-every');
    const y = await page.evaluate(() => scrollY); await watchEnter(page);
    await page.selectOption('#schedule-every', '1440'); await page.getByText('Schedule saved').waitFor(); await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => (window as any).__enter), 0, 'no entrance animation');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'schedule-every', 'focus stays on the control');
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - y) < 5, 'same scroll');
    assert.equal(await page.inputValue('#schedule-every'), '1440');

    // 2. members page: after "Send invite" the form comes back empty (a save never restores typed text)
    await page.goto(`${B}/app/orgs/${org}/members`); await page.locator('input[name=email]').waitFor();
    await page.fill('input[name=email]', 'new@x.io'); await page.click('text=Send invite'); await page.getByText('Invite sent').waitFor();
    await page.locator('main', { hasText: 'new@x.io' }).waitFor(); await page.waitForTimeout(300);
    assert.equal(await page.inputValue('input[name=email]'), '', 'invite form is empty again');

    // 3. a run that stays queued refreshes itself every 3 s
    const run = (await t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:6505/', maxPages: 1 })).json();
    await page.goto(`${B}/app/orgs/${org}/runs/${run.id}`); await page.locator('main h1').waitFor();
    const polls = (async () => { let n = 0; page.on('request', r => { if (r.method() === 'GET' && new URL(r.url()).pathname === `/orgs/${org}/runs/${run.id}`) n++; }); await page.waitForTimeout(7000); return n; })();
    const cancel = page.getByRole('button', { name: /Cancel run/ }); await cancel.focus(); await watchEnter(page);
    const refreshes = await polls;
    assert.ok(refreshes >= 1, 'the running run refreshed itself');
    assert.equal(await page.evaluate(() => (window as any).__enter), 0, 'no flicker while running');
    assert.match((await page.evaluate(() => document.activeElement?.textContent)) ?? '', /Cancel run/, 'focus stays on Cancel run');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});

test('double-clicking "Add uptime check" or "Add runner" creates one, not two', { ...needsPg, ...nonRoot }, async () => {
  const port = 4995; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('twice@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6506/', maxPages: 1 } })).json();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext(); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const B = `http://127.0.0.1:${port}`;
    await page.goto(`${B}/app/orgs/${org}/projects/${p.id}`); await page.locator('#add-uptime').waitFor();
    await page.dblclick('#add-uptime'); await page.getByText('Uptime check added').first().waitFor(); await page.waitForTimeout(800);
    assert.equal((await t.as(u).get(`/orgs/${org}/projects/${p.id}/uptime`)).json().checks.length, 1, 'one uptime check');
    await page.goto(`${B}/app/orgs/${org}/members`); await page.locator('#add-runner').waitFor();
    await page.fill('#runner-name', 'office'); await page.dblclick('#add-runner'); await page.getByText('shown once').waitFor(); await page.waitForTimeout(800);
    assert.equal((await t.as(u).get(`/orgs/${org}/runners`)).json().runners.length, 1, 'one runner');
  } finally { await browser.close(); await t.app.close(); }
});
