/** SCOPE-21: creating an API key updates the list beside the form, without a reload. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('keys page: a new key appears in the list at once, and its secret stays shown once', { ...needsPg, ...nonRoot }, async () => {
  const port = 4996; const t = await platform({ appUrl: `http://127.0.0.1:${port}` } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const u = await t.user('keys-ui@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ctx = await browser.newContext(); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    let reloads = 0; page.on('framenavigated', f => { if (f === page.mainFrame()) reloads++; });
    await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/keys`); await page.getByText('No keys yet').waitFor();
    reloads = 0;
    await page.fill('input[name=name]', 'GitHub Actions'); await page.getByRole('button', { name: 'Create key' }).click();
    await page.getByText('Copy this key now').waitFor();
    const list = page.locator('section.panel', { has: page.locator('h2', { hasText: 'API keys' }) });
    await list.getByRole('cell', { name: 'GitHub Actions' }).waitFor({ timeout: 3000 });
    assert.equal(await list.getByText('No keys yet').count(), 0, 'empty message is gone');
    assert.equal((await list.locator('.count').innerText()).trim(), '1', 'count says 1');
    const secret = (await page.locator('pre.secret').innerText()).trim();
    assert.match(secret, /^tp_live_/, 'the new secret is still shown under the form');
    assert.equal(await list.getByText(secret).count(), 0, 'the list never shows the whole secret');
    assert.equal(await page.inputValue('input[name=name]'), '', 'name field is cleared');
    assert.equal(reloads, 0, 'no page reload');
    // a second key: both listed, the box shows the newest secret
    await page.fill('input[name=name]', 'Nightly'); await page.getByRole('button', { name: 'Create key' }).click();
    await list.getByRole('cell', { name: 'Nightly' }).waitFor({ timeout: 3000 });
    assert.equal((await list.locator('.count').innerText()).trim(), '2');
    assert.notEqual((await page.locator('pre.secret').innerText()).trim(), secret, 'shows the newest secret');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});
