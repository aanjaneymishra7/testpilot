/** SCOPE-11: in-app beta feedback, plus a real-Chrome run of the whole beta path (invite link -> signup -> feedback). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';

const tick = () => new Promise(r => setTimeout(r, 50));
const rows = async (t: any) => (await t.db.query(`select email, org_id, page, rating, message from feedback order by at, id`)).rows;

test('feedback: logged in only, CSRF-protected, validated, page path only, org only if a member, emailed to the operator', needsPg, async () => {
  const t = await platform({ opsEmail: 'ops@testpilot.test' });
  assert.equal((await t.post('/feedback', { message: 'hi' })).statusCode, 401);
  const u = await t.user('zoe@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Mine' })).json().id;
  const e = await t.user('eve@x.io'); const other = (await t.as(e).post('/orgs', { name: 'Theirs' })).json().id;
  assert.equal((await t.app.inject({ method: 'POST', url: '/feedback', payload: { message: 'x' }, headers: { cookie: u.cookie, 'content-type': 'application/json' } })).statusCode, 403, 'no CSRF token');
  for (const bad of [{}, { message: '   ' }, { message: 'x'.repeat(4001) }, { message: 'ok', rating: 6 }, { message: 'ok', rating: 0 }, { message: 'ok', rating: 2.5 }, { message: 7 }])
    assert.equal((await t.as(u).post('/feedback', bad)).statusCode, 400, JSON.stringify(bad).slice(0, 60));
  t.mail.sent.length = 0;
  const ok = await t.as(u).post('/feedback', { message: ' Love it <script>alert(1)</script>\r\nbut slow ', rating: 4, page: '/reset-password?token=SECRET#x', orgId: org });
  assert.equal(ok.statusCode, 201, ok.body);
  await t.as(u).post('/feedback', { message: 'two', page: 'javascript:alert(1)', orgId: other });
  await t.as(u).post('/feedback', { message: 'three', page: '/app/orgs/' + org, orgId: 'not-a-uuid' });
  assert.deepEqual(await rows(t), [
    { email: 'zoe@x.io', org_id: org, page: '/reset-password', rating: 4, message: 'Love it <script>alert(1)</script>\nbut slow' },
    { email: 'zoe@x.io', org_id: null, page: '/', rating: null, message: 'two' },
    { email: 'zoe@x.io', org_id: null, page: '/app/orgs/' + org, rating: null, message: 'three' }]);
  await tick();
  const m = t.mail.sent.filter(x => x.to === 'ops@testpilot.test');
  assert.equal(m.length, 3); assert.equal(m[0].subject, 'TestPilot feedback (4/5) from zoe@x.io');
  assert.match(m[0].text, /Page: https:\/\/app\.test\/reset-password\n/); assert.ok(!m[0].text.includes('SECRET'), 'no query string anywhere');
});

test('feedback: 10 per person per day; others unaffected; still saved when no operator email is set or email fails', needsPg, async () => {
  const t = await platform();
  const u = await t.user('a@x.io'), v = await t.user('b@x.io');
  t.mail.failNext = true;
  for (let i = 0; i < 10; i++) assert.equal((await t.as(u).post('/feedback', { message: 'm' + i })).statusCode, 201);
  const lim = await t.as(u).post('/feedback', { message: 'eleven' }); assert.equal(lim.statusCode, 429); assert.match(lim.json().message, /tomorrow/);
  assert.equal((await t.as(v).post('/feedback', { message: 'mine' })).statusCode, 201);
  await t.db.query(`update feedback set at = at - interval '25 hours' where email = 'a@x.io'`);
  assert.equal((await t.as(u).post('/feedback', { message: 'next day' })).statusCode, 201);
  await tick(); assert.equal(t.mail.sent.filter(x => /feedback/.test(x.subject)).length, 0, 'no TP_OPS_EMAIL: nothing emailed');
  assert.equal((await rows(t)).length, 12);
});

test('E2E in Chrome: open sign-up (an old invite link still works), log in, send feedback with a rating', { ...needsPg, skip: process.getuid?.() === 0 && 'browser needs non-root' }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4982, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, opsEmail: 'ops@testpilot.test' } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const page = await browser.newPage();
    // SCOPE-19: a link shared during the beta still opens a normal sign-up page, with no code box
    await page.goto(base + '/signup?invite=LAUNCH-2026');
    await page.getByText('Free to start. No card needed.').waitFor();
    assert.equal(await page.locator('input[name=inviteCode]').count(), 0, 'no invite code box');
    assert.equal(await page.getByText(/private beta|invite code/i).count(), 0, 'no beta wording');
    await page.fill('input[name=name]', 'Tess Rao'); await page.fill('input[name=email]', 'tess@x.io'); await page.fill('input[name=orgName]', 'Tess Labs');
    await page.fill('input[name=password]', PW); await page.fill('input[name=passwordConfirm]', PW); await page.click('button[type=submit]');
    await page.getByText('Check your email').waitFor();
    await t.flush(); await page.goto(base + '/verify-email?token=' + t.mail.link('tess@x.io', '/verify-email')); await page.getByText('Email confirmed').waitFor();
    await page.goto(base + '/login'); await page.fill('input[name=email]', 'tess@x.io'); await page.fill('input[name=password]', PW); await page.click('button[type=submit]');
    await page.waitForURL(base + '/app');
    await page.locator('#feedback-side, #feedback-top').locator('visible=true').first().click();
    await page.fill('dialog textarea[name=message]', 'The setup was easy.');
    await page.getByRole('button', { name: '4 of 5' }).click();
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByText('Thanks! Your feedback was sent.').waitFor();
    assert.equal(await page.locator('dialog').count(), 0, 'dialog closed');
    assert.deepEqual(await rows(t), [{ email: 'tess@x.io', org_id: null, page: '/app', rating: 4, message: 'The setup was easy.' }]);
    // and a plain /signup works for anyone
    const p2 = await browser.newPage(); await p2.goto(base + '/signup');
    await p2.fill('input[name=name]', 'Any Body'); await p2.fill('input[name=email]', 'anybody@x.io'); await p2.fill('input[name=orgName]', 'Anywhere');
    await p2.fill('input[name=password]', PW); await p2.fill('input[name=passwordConfirm]', PW); await p2.click('button[type=submit]');
    await p2.getByText('Check your email').waitFor();
  } finally { await browser.close(); await t.app.close(); }
});

test('feedback: if the operator email fails, the feedback is still saved and the server keeps going', needsPg, async () => {
  const t = await platform({ opsEmail: 'ops@testpilot.test' });
  const u = await t.user('a@x.io');
  t.mail.failNext = true;
  assert.equal((await t.as(u).post('/feedback', { message: 'saved anyway' })).statusCode, 201);
  await tick();
  assert.deepEqual((await rows(t)).map((r: any) => r.message), ['saved anyway']);
  assert.equal((await t.as(u).post('/feedback', { message: 'next' })).statusCode, 201, 'still serving');
});
