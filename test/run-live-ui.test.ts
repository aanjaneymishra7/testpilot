/** SCOPE-22: while a run is going, its page updates in place. No replayed entrance animation, no rebuilt menu, and
 *  no redraw at all when nothing changed. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('running run: the page stays still when nothing changes, and updates in place when something does', { ...needsPg, ...nonRoot }, async () => {
  const port = 4992; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('live@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6505/', maxPages: 1 } })).json();
  const run = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`, {})).json();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    let polls = 0; page.on('request', r => { if (r.method() === 'GET' && new URL(r.url()).pathname === `/orgs/${org}/runs/${run.id}`) polls++; });
    await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/runs/${run.id}`); await page.locator('main h1').waitFor(); await page.waitForTimeout(1200);
    await page.evaluate(() => { const w = window as any; w.__anims = []; w.__app = 0; w.__side = 0;
      for (const el of document.querySelectorAll('#app section, #side select')) (el as any).__first = true;
      new MutationObserver(ms => { for (const m of ms) { if ((m.target as Element).closest?.('#side')) w.__side++; else w.__app++; } }).observe(document.body, { childList: true, subtree: true });
      document.addEventListener('animationstart', e => { const a = e as AnimationEvent; if (a.animationName !== 'spin') w.__anims.push(a.animationName); }, true); });

    // 1. nothing changes: it keeps checking, but nothing on the page is touched
    polls = 0; await page.waitForTimeout(7000);
    assert.ok(polls >= 2, `it kept checking (${polls})`);
    const still = await page.evaluate(() => { const w = window as any; return { app: w.__app, side: w.__side, anims: w.__anims, kept: [...document.querySelectorAll('#app section')].every(e => (e as any).__first) }; });
    assert.deepEqual(still, { app: 0, side: 0, anims: [], kept: true }, 'no redraw, no animation');

    // 2. the run moves on: the new state shows up, in place
    await t.db.query(`update runs set status = 'running' where id = $1`, [run.id]);
    await t.db.query(`insert into findings (run_id, org_id, severity, type, url, message) values ($1, $2, 'major', 'console', 'http://127.0.0.1:6505/', 'Live finding appears')`, [run.id, org]);
    await page.getByText('Live finding appears').waitFor({ timeout: 5000 });
    const moved = await page.evaluate(() => { const w = window as any; return { side: w.__side, anims: w.__anims, sideKept: !!(document.querySelector('#side select') as any)?.__first }; });
    assert.deepEqual(moved.anims, [], 'the update plays no entrance animation');
    assert.equal(moved.side, 0, 'the menu is not rebuilt'); assert.ok(moved.sideKept);
    assert.equal((await page.locator('.stat .v').first().innerText()).trim(), '1', 'Major / critical count updated');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});
