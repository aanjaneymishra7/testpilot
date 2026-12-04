/** SCOPE-12/14: the separate admin console and the Account page, clicked through in real Chrome. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW, adminLoginInBrowser } from './helpers/platform.js';

const skip = process.getuid?.() === 0 && 'browser needs non-root';

test('E2E in Chrome: the separate admin console: login with code, one-time password, users, account controls, org, runs, admins, audit, CSV, logout; customers never get in', { ...needsPg, skip }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4983, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  const errors: string[] = [];
  try {
    const c = await (t as any).adminAuth.create('boss@testpilot.test', 'server');
    const ann = await t.user('ann@x.io');
    const annOrg = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
    const run = (await t.as(ann).post(`/orgs/${annOrg}/runs`, { url: 'http://127.0.0.1:1/', maxPages: 1 })).json().id;
    // Ann (a customer): no Admin link; the console sends her to the admin login; the old URL redirects there too
    const ca = await browser.newContext(); const [n, v] = ann.cookie.split('='); await ca.addCookies([{ name: n, value: v, url: base }]);
    const pa = await ca.newPage();
    await pa.goto(base + '/app'); await pa.getByRole('link', { name: 'Settings' }).waitFor();
    assert.equal(await pa.getByRole('link', { name: 'Admin', exact: true }).count(), 0);
    await pa.goto(base + '/app/admin/users/' + ann.id); await pa.waitForURL(/\/admin\/login/);
    await pa.getByRole('heading', { name: 'Admin log in' }).waitFor();

    // Boss: wrong code first, then the right one; the one-time password must be changed
    const cb = await browser.newContext({ acceptDownloads: true });
    const pb = await cb.newPage();
    pb.on('pageerror', e => errors.push(String(e))); pb.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    await pb.goto(base + '/admin/users'); await pb.waitForURL(/\/admin\/login\?next=%2Fadmin%2Fusers/);
    await pb.getByLabel('Email').fill(c.email); await pb.getByLabel('Password', { exact: true }).fill(c.password); await pb.getByLabel('Authenticator code').fill('000000');
    await pb.getByRole('button', { name: 'Log in' }).click();
    await pb.getByText('Wrong email, password or code.').waitFor();
    await adminLoginInBrowser(pb, t, base, c.email, c.password, c.totpSecret);
    await pb.getByText('Choose a new password before using the console.').waitFor();
    await pb.getByLabel('Current password').fill(c.password);
    await pb.getByLabel('New password (10+ characters)').fill('admin-Staple-battery-77'); await pb.getByLabel('New password again').fill('admin-Staple-battery-77');
    await pb.getByRole('button', { name: 'Change password' }).click();
    await pb.locator('#admin-stats').getByText('Users').waitFor();
    await pb.locator('#admin-me', { hasText: 'boss@testpilot.test' }).waitFor();

    // Users: list, search, open Ann
    await pb.getByRole('link', { name: 'Users', exact: true }).click();
    await pb.locator('#admin-users').getByRole('link', { name: 'ann@x.io' }).waitFor();
    const [dl] = await Promise.all([pb.waitForEvent('download'), pb.locator('#users-csv').click()]);
    assert.match(dl.suggestedFilename(), /^testpilot-users-\d{4}-\d{2}-\d{2}\.csv$/);
    assert.match(await (await import('node:fs/promises')).readFile(await dl.path(), 'utf8'), /ann@x\.io/);
    await pb.getByLabel('Search email or id').fill('ann@'); await pb.getByRole('button', { name: 'Show' }).click();
    await pb.waitForURL(/q=ann%40/);
    await pb.locator('#admin-users').getByRole('link', { name: 'ann@x.io' }).click();
    await pb.locator('#admin-user-facts').waitFor();
    // account controls: reset link, then suspend
    await pb.getByText('Email a password-reset link').click();
    const resetForm = pb.locator('form', { has: pb.getByRole('button', { name: 'Send reset link' }) });
    await resetForm.getByLabel('Reason (goes in the audit log)').fill('User asked by email');
    await resetForm.getByRole('button', { name: 'Send reset link' }).click();
    await resetForm.getByText('Sent to ann@x.io.').waitFor();
    await pb.getByText('Suspend', { exact: true }).click();
    const susp = pb.locator('form', { has: pb.getByRole('button', { name: 'Suspend user' }) });
    await susp.getByLabel('Reason (goes in the audit log)').fill('Scanning sites without permission');
    await susp.getByRole('button', { name: 'Suspend user' }).click();
    await pb.locator('#modal-ok').click();
    await pb.getByText(/Suspended .* by boss@testpilot.test: Scanning sites without permission/).waitFor();
    await pa.goto(base + '/app'); await pa.waitForURL(/\/login/);   // Ann is thrown out
    // last owner can't be demoted: the error is shown in the form
    const orgRow = pb.locator('#admin-user-orgs tr[data-org="Ann Co"]');
    await orgRow.getByText('Change', { exact: true }).click();
    await orgRow.getByLabel('Reason (goes in the audit log)').fill('Testing the owner rule');
    await orgRow.getByRole('button', { name: 'Change role' }).click();
    await orgRow.getByText('An organisation needs at least one owner').waitFor();

    // Organisation: change plan, see members and runs
    await orgRow.getByRole('link', { name: 'Ann Co' }).click();
    await pb.locator('#admin-org-plan').waitFor();
    await pb.getByLabel('New plan').selectOption('team');
    await pb.locator('form', { has: pb.getByLabel('New plan') }).getByLabel('Reason (goes in the audit log)').fill('Beta tester upgrade');
    await pb.getByRole('button', { name: 'Change plan' }).click();
    await pb.locator('#admin-org-plan', { hasText: 'team' }).waitFor();
    assert.equal((await t.db.query(`select plan from orgs where id = $1`, [annOrg])).rows[0].plan, 'team');

    // All runs, then one run
    await pb.getByRole('link', { name: 'All runs' }).first().click();
    await pb.locator('#admin-runs').getByRole('link', { name: 'Ann Co' }).waitFor();
    await pb.locator(`#admin-runs a[href="/admin/runs/${run}"]`).click();
    await pb.locator('#admin-run-facts').getByText('ann@x.io').waitFor();

    // Admins: add one, the credentials are shown once
    await pb.getByRole('link', { name: 'Admins' }).click();
    await pb.getByLabel('Their email').fill('second@testpilot.test');
    await pb.locator('form', { has: pb.getByLabel('Their email') }).getByLabel('Reason (goes in the audit log)').fill('Second admin for support');
    await pb.getByRole('button', { name: 'Add admin' }).click();
    await pb.locator('#admin-credentials').getByText('shown only once').waitFor();
    const pw2 = (await pb.locator('#cred-password').textContent())!.trim();
    const key2 = (await pb.locator('#cred-key').textContent())!.replace(/ /g, '');
    await pb.locator('#admin-admins tr[data-email="second@testpilot.test"]').getByText('Not set up yet').waitFor();
    assert.equal((await t.adminLogin('second@testpilot.test', key2, pw2)).statusCode, 200, 'the shown credentials work');

    // Audit log
    await pb.getByRole('link', { name: 'Audit log' }).click();
    await pb.locator('#admin-audit tr', { hasText: 'create admin' }).waitFor();
    const rows = await pb.locator('#admin-audit tr').allTextContents();
    for (const want of [/suspend user.*Scanning sites/, /set plan.*team/, /send password reset.*ann@x\.io/, /admin login/, /admin login failed/, /view run/, /export users/])
      assert.ok(rows.some(r => want.test(r)), want + '\n' + rows.join('\n'));

    // Log out: back to the login page, and the console needs a login again
    await pb.locator('#admin-logout').click();
    await pb.waitForURL(/\/admin\/login/);
    await pb.goto(base + '/admin'); await pb.waitForURL(/\/admin\/login/);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});

test('E2E in Chrome: Account page shows details and devices, changes the password, and deletes the account', { ...needsPg, skip }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4984, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const zoe = await t.user('zoe@x.io'); await t.relogin(zoe);   // a second device
    await t.as(zoe).post('/orgs', { name: 'Zoe Solo' });
    const c = await browser.newContext(); const [n, v] = zoe.cookie.split('='); await c.addCookies([{ name: n, value: v, url: base }]);
    const p = await c.newPage();
    await p.goto(base + '/app'); await p.getByRole('link', { name: 'Settings' }).click();
    await p.locator('#acc-email', { hasText: 'zoe@x.io' }).waitFor();
    assert.equal(await p.locator('#devices tr').count(), 3, 'header + 2 devices');
    await p.getByText('This device').waitFor();
    await p.getByLabel('Current password').fill(PW); await p.getByLabel('New password (10+ characters)').fill('brand-New-horse-77');
    await p.getByRole('button', { name: 'Change password' }).click();
    await p.getByText('Password changed. 1 other device was logged out.').waitFor();
    await p.reload(); await p.locator('#acc-email').waitFor();
    assert.equal(await p.locator('#devices tr').count(), 2, 'only this device left');
    await p.getByText('This also deletes "Zoe Solo"').waitFor();
    await p.getByLabel('Type your email to confirm').fill('zoe@x.io'); await p.getByLabel('Password', { exact: true }).fill('brand-New-horse-77');
    await p.getByRole('button', { name: 'Delete my account' }).click();
    await p.locator('#modal-ok').click();
    await p.waitForURL(/\/login/);
    assert.equal((await t.db.query(`select count(*)::int n from users where email = 'zoe@x.io'`)).rows[0].n, 0);
  } finally { await browser.close(); await t.app.close(); }
});
