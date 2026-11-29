/** SCOPE-12: the Admin area and the Account page, clicked through in real Chrome. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';

const skip = process.getuid?.() === 0 && 'browser needs non-root';

test('E2E in Chrome: admin finds a user, suspends them (they are thrown out), changes an org plan, reads the audit log; non-admins see no Admin', { ...needsPg, skip }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4983, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, superAdmins: new Set(['boss@testpilot.test']) } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const boss = await t.user('boss@testpilot.test'); const ann = await t.user('ann@x.io');
    const annOrg = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
    const ctx = async (u: any) => { const c = await browser.newContext(); const [n, v] = u.cookie.split('='); await c.addCookies([{ name: n, value: v, url: base }]); return c.newPage(); };
    // Ann: no Admin link, and the admin URL is just "not found"
    const pa = await ctx(ann);
    await pa.goto(base + '/app'); await pa.getByRole('link', { name: 'Account' }).waitFor();
    assert.equal(await pa.getByRole('link', { name: 'Admin', exact: true }).count(), 0);
    await pa.goto(base + '/app/admin'); await pa.getByText('Not found.').waitFor();
    // Boss
    const pb = await ctx(boss);
    await pb.goto(base + '/app'); await pb.getByRole('link', { name: 'Admin', exact: true }).click();
    await pb.locator('#admin-stats').getByText('Users').waitFor();
    await pb.getByLabel('Find a user by email or id').fill('ann@');
    await pb.locator('form', { has: pb.getByLabel('Find a user by email or id') }).getByRole('button', { name: 'Search' }).click();
    await pb.locator('#admin-users').getByRole('link', { name: 'ann@x.io' }).click();
    await pb.locator('#admin-user-facts').waitFor();
    await pb.getByLabel('Reason (goes in the audit log)').fill('Scanning sites without permission');
    await pb.getByRole('button', { name: 'Suspend user' }).click();
    await pb.locator('#modal-ok').click();
    await pb.getByText(/Suspended .* by boss@testpilot.test: Scanning sites without permission/).waitFor();
    // Ann is thrown out on her next page load
    await pa.goto(base + '/app'); await pa.waitForURL(/\/login/);
    // org plan
    await pb.getByRole('link', { name: 'Ann Co' }).click();
    await pb.locator('#admin-org-plan').waitFor();
    await pb.getByLabel('New plan').selectOption('team');
    await pb.locator('form', { has: pb.getByLabel('New plan') }).getByLabel('Reason (goes in the audit log)').fill('Beta tester upgrade');
    await pb.getByRole('button', { name: 'Change plan' }).click();
    await pb.locator('#admin-org-plan', { hasText: 'team' }).waitFor();
    assert.equal((await t.db.query(`select plan from orgs where id = $1`, [annOrg])).rows[0].plan, 'team');
    // audit
    await pb.goto(base + '/app/admin/audit');
    await pb.locator('#admin-audit tr', { hasText: 'set plan' }).waitFor();   // the page draws after its data arrives
    const rows = await pb.locator('#admin-audit tr').allTextContents();
    assert.ok(rows.some(r => /suspend user/.test(r) && /Scanning sites/.test(r)), rows.join('\n'));
    assert.ok(rows.some(r => /set plan/.test(r) && /team/.test(r)));
    assert.ok(rows.some(r => /search users/.test(r) && /ann@/.test(r)), rows.join('\n'));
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
    await p.goto(base + '/app'); await p.getByRole('link', { name: 'Account' }).click();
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
