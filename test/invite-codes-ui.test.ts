/** SCOPE-13: the Invite codes panel on the Admin page, clicked through in real Chrome. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';

const skip = process.getuid?.() === 0 && 'browser needs non-root';

test('E2E in Chrome: admin creates a code, gets the share link, the code works at sign-up, admin turns it off', { ...needsPg, skip }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4984, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, superAdmins: new Set(['boss@testpilot.test']) } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const boss = await t.user('boss@testpilot.test');
    const c = await browser.newContext(); const [n, v] = boss.cookie.split('='); await c.addCookies([{ name: n, value: v, url: base }]);
    await c.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    const pb = await c.newPage();
    await pb.goto(base + '/app/admin');
    const panel = pb.locator('section', { has: pb.getByRole('heading', { name: 'Invite codes' }) });
    await panel.getByText('Sign-up is open to everyone').waitFor();
    await panel.getByLabel('Who is it for').fill('Rahul from QA');
    await panel.getByLabel('Account limit (empty = no limit)').fill('1');
    await panel.getByLabel('Custom code (empty = random)').fill('rahul-2026');
    await panel.getByRole('button', { name: 'Create code' }).click();
    await pb.locator('#new-invite').getByText(`${base}/signup?invite=RAHUL-2026`).waitFor();
    await panel.getByText('Sign-up is invite-only').waitFor();
    const row = panel.locator('tr[data-code="RAHUL-2026"]');
    await row.getByText('Rahul from QA').waitFor();
    assert.equal((await row.locator('td').nth(2).textContent())?.trim(), '0 / 1');
    await pb.locator('#new-invite').getByRole('button', { name: /Copy/ }).click();
    assert.equal(await pb.evaluate(() => navigator.clipboard.readText()), `${base}/signup?invite=RAHUL-2026`);

    // Someone opens the link: the code is filled in and sign-up works
    const pg = await (await browser.newContext()).newPage();
    await pg.goto(`${base}/signup?invite=RAHUL-2026`);
    await pg.getByLabel(/Invite code/i).waitFor();
    assert.equal(await pg.getByLabel(/Invite code/i).inputValue(), 'RAHUL-2026');
    assert.equal((await t.post('/auth/signup', { email: 'rahul@x.io', password: 'correct horse battery staple 9', inviteCode: 'RAHUL-2026' })).statusCode, 202);

    // Admin sees the account counted, turns the code off
    await pb.reload();
    await row.locator('td', { hasText: '1 / 1' }).waitFor();
    await row.getByRole('button', { name: 'Turn off' }).click();
    await pb.locator('#modal-ok').click();
    await row.getByText('Off', { exact: true }).waitFor();
    await panel.getByText('Sign-up is open to everyone').waitFor();
    assert.notEqual((await t.db.query(`select disabled_at from invite_codes where code = 'RAHUL-2026'`)).rows[0].disabled_at, null);

    // Audit log shows the code
    await pb.goto(base + '/app/admin/audit');
    await pb.locator('#admin-audit').getByText('code: RAHUL-2026').first().waitFor();
    assert.equal(await pb.locator('#admin-audit tr', { hasText: 'disable invite code' }).count(), 1);
  } finally { await browser.close(); await t.app.close(); }
});
