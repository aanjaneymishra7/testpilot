/** Owner bug report (2026-12-11): ticking an "Automatic checks" box reloaded the whole project page and jumped to the top.
 *  Now a tick saves only that setting, the page stays put, and quick ticks in a row all stick. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('project page: ticking automatic checks saves without reloading or scrolling', { ...needsPg, ...nonRoot }, async () => {
  const port = 4993; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('checks@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6504/', maxPages: 1 } })).json();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 600 } }); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/projects/${p.id}`);
    await page.locator('#seo-checks').waitFor();
    let projectLoads = 0;
    page.on('request', r => { if (r.method() === 'GET' && new URL(r.url()).pathname === `/orgs/${org}/projects/${p.id}`) projectLoads++; });

    await page.locator('#seo-checks').scrollIntoViewIfNeeded();
    const marker = await page.evaluate(() => { const el = document.getElementById('seo-checks')!; (el as any).__same = true; return window.scrollY; });
    assert.ok(marker > 0, 'the checks panel is below the fold');

    // three quick ticks in a row
    await page.click('#seo-checks'); await page.click('#content-checks'); await page.click('#security-checks');
    await page.getByText('Saved').first().waitFor();
    await page.waitForTimeout(800);

    assert.equal(await page.evaluate(() => (document.getElementById('seo-checks') as any).__same === true), true, 'same element: the page was not re-rendered');
    assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - marker) < 5, 'did not jump to the top');
    assert.equal(projectLoads, 0, 'the project was not reloaded');
    const cfg = (await t.as(u).get(`/orgs/${org}/projects/${p.id}`)).json().config;
    assert.equal(cfg.seo, true); assert.equal(cfg.contentChecks, true); assert.equal(cfg.securityChecks, true, 'quick ticks did not overwrite each other');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});
