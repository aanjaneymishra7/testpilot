import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Browser } from 'playwright-core';
import { launchBrowser } from '../src/engine/browser.js';
import { TestInbox } from '../src/otp/inbox.js';
import { login, findOtpInputs } from '../src/engine/auth.js';
import { newRun } from '../src/engine/run.js';

const inbox = new TestInbox();
let app: ChildProcess, browser: Browser;
before(async () => {
  await inbox.listen(2531);
  app = spawn('node', ['demo/otp-app.mjs'], { env: { ...process.env, PORT: '5071', SMTP_PORT: '2531' }, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  browser = (await launchBrowser()).browser;
});
after(async () => { await browser.close(); app.kill(); await inbox.close(); });

test('email OTP login end-to-end with split boxes', async () => {
  const page = await browser.newPage();
  const run = newRun();
  const ctx = await login(page, { loginUrl: 'http://localhost:5071/login', otp: 'email' }, { email: inbox }, run);
  assert.ok(ctx, 'otp context returned');
  assert.match(ctx!.code, /^\d{6}$/);
  assert.equal(run.auth?.loggedIn, true, JSON.stringify(run.findings));
  assert.match(page.url(), /\/dashboard$/);
  await page.waitForSelector('text=Signed in as');
  assert.ok(ctx!.preVerifyCookies.some(c => c.name === 'sid'));
  await page.close();
});

test('detects split OTP boxes vs none', async () => {
  const page = await browser.newPage();
  await page.setContent('<input maxlength=1><input maxlength=1><input maxlength=1><input maxlength=1>');
  assert.equal((await findOtpInputs(page))?.kind, 'split');
  await page.setContent('<input autocomplete="one-time-code">');
  assert.equal((await findOtpInputs(page))?.kind, 'single');
  await page.setContent('<input name="email">');
  assert.equal(await findOtpInputs(page), null);
  await page.close();
});

test('wrong page = clear error', async () => {
  const page = await browser.newPage();
  await page.setContent('<p>no form</p>');
  await assert.rejects(login(page, { loginUrl: 'http://localhost:5071/nothing', otp: 'email' }, { email: inbox }, newRun()), /No email\/phone field/);
  await page.close();
});
