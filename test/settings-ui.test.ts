/** SCOPE-15: the Settings page in real Chrome: theme and motion (saved, applied on another device, header button in sync),
 *  date & time applied to run times, start page after login, account sections, reset link, log out everywhere. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';

const skip = !existsSync('/usr/bin/google-chrome') && 'Chrome not installed';

test('E2E in Chrome: Settings page', { ...needsPg, skip }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4987, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  const errors: string[] = [];
  try {
    const ann = await t.user('ann@x.io');
    const org = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
    const runAt = new Date('2026-12-04T16:42:00Z');
    await t.db.query(`insert into runs (org_id, created_by_user, target_url, config, status, created_at, finished_at) values ($1, $2, 'https://example.com/', '{}', 'passed', $3, $3)`, [org, ann.id, runAt]);
    const open = async (u: any, o: any = {}) => {
      const c = await browser.newContext({ timezoneId: 'America/New_York', colorScheme: 'light', locale: 'en-US', ...o });
      if (u) { const [n, v] = u.cookie.split('='); await c.addCookies([{ name: n, value: v, url: base }]); }
      const p = await c.newPage();
      p.on('pageerror', e => errors.push(String(e))); p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
      return p;
    };
    const p = await open(ann);
    await p.goto(base + '/app'); await p.getByRole('link', { name: 'Settings' }).click();
    await p.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
    assert.equal(await p.locator('#set-zone').inputValue(), 'auto');
    assert.match((await p.locator('#set-zone option[value=auto]').textContent())!, /Automatic \(America\/New_York\)/);

    // Appearance: dark, saved, and applied on a second device that prefers light
    await p.locator('#set-theme').selectOption('dark');
    await p.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await p.locator('label', { has: p.locator('#set-theme') }).getByText('Saved').waitFor();
    const phone = await open(await t.relogin(ann));
    await phone.goto(base + '/app'); await phone.getByRole('link', { name: 'Settings' }).waitFor();
    assert.equal(await phone.evaluate(() => document.documentElement.dataset.theme), 'dark', 'follows the account');
    // the header button flips it and the setting follows
    await p.locator('.theme-btn').first().click();
    await p.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert.equal(await p.locator('#set-theme').inputValue(), 'light');
    await p.waitForTimeout(300);
    assert.equal((await t.as(ann).get('/account/settings')).json().theme, 'light');
    // match my device: a dark-scheme device shows dark
    await p.locator('#set-theme').selectOption('system'); await p.locator('label', { has: p.locator('#set-theme') }).getByText('Saved').waitFor();
    const darkDevice = await open(ann, { colorScheme: 'dark' });
    await darkDevice.goto(base + '/app/settings'); await darkDevice.locator('#set-theme').waitFor();
    assert.equal(await darkDevice.evaluate(() => document.documentElement.dataset.theme), 'dark');
    assert.equal(await p.evaluate(() => document.documentElement.dataset.theme), 'light');

    // Motion: reduce switches animations off
    await p.locator('#set-motion').selectOption('reduce');
    await p.waitForFunction(() => document.documentElement.dataset.motion === 'reduce');
    assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.theme-btn svg')!).transitionDuration), '0.001s');
    await p.locator('#set-motion').selectOption('system');
    await p.waitForFunction(() => !document.documentElement.dataset.motion);

    // Date & time: preview and real run times follow the settings
    await p.locator('#set-zone').selectOption('Asia/Kolkata'); await p.locator('label', { has: p.locator('#set-zone') }).getByText('Saved').waitFor();
    await p.locator('#set-clock').selectOption('24'); await p.locator('label', { has: p.locator('#set-clock') }).getByText('Saved').waitFor();
    await p.locator('#set-date').selectOption('ymd'); await p.locator('label', { has: p.locator('#set-date') }).getByText('Saved').waitFor();
    assert.match((await p.locator('#time-preview').textContent())!, /^\d{4}-\d{2}-\d{2}, \d{2}:\d{2}$/);
    await p.goto(base + `/app/orgs/${org}`);
    await p.locator('td[title="2026-12-04, 22:12"]').waitFor();   // 16:42 UTC in Kolkata, 24-hour, year-month-day (hover text on the runs list)
    await p.goto(base + '/app/settings');
    await p.locator('#set-clock').selectOption('12'); await p.locator('#set-date').selectOption('mdy');
    await p.locator('label', { has: p.locator('#set-date') }).getByText('Saved').waitFor();
    await p.goto(base + `/app/orgs/${org}`);
    await p.locator('tbody td[title]').first().waitFor();
    assert.match((await p.locator('tbody td[title]').first().getAttribute('title'))!, /^Dec 04, 2026, 10:12\s?PM$/);
    // only the clock decides: automatic date style in a US browser (12-hour by default) with the 24-hour clock chosen
    await p.goto(base + '/app/settings');
    await p.locator('#set-date').selectOption('auto'); await p.locator('label', { has: p.locator('#set-date') }).getByText('Saved').waitFor();
    await p.locator('#set-clock').selectOption('24'); await p.locator('label', { has: p.locator('#set-clock') }).getByText('Saved').waitFor();
    assert.match((await p.locator('#time-preview').textContent())!, /, \d{2}:\d{2}$/, '24-hour, no AM/PM');
    await p.goto(base + `/app/orgs/${org}`); await p.locator('tbody td[title]').first().waitFor();
    assert.match((await p.locator('tbody td[title]').first().getAttribute('title'))!, /^Dec 4, 2026, 22:12$/);

    // Start page: open Ann Co's projects after logging in; a ?next= link still wins
    await p.goto(base + '/app/settings'); await p.locator('#set-start-org').waitFor();
    assert.equal(await p.locator('#set-start-view').isHidden(), true, 'no "Open" choice until an organisation is picked');
    await p.locator('#set-start-org').selectOption(org);
    await p.locator('#set-start-view').waitFor();
    await p.locator('#set-start-view').selectOption('projects'); await p.locator('label', { has: p.locator('#set-start-view') }).getByText('Saved').waitFor();
    const fresh = await open(null);
    await fresh.goto(base + '/login');
    await fresh.getByLabel('Email').fill('ann@x.io'); await fresh.getByLabel('Password').fill(PW);
    await fresh.getByRole('button', { name: 'Log in' }).click();
    await fresh.waitForURL(base + `/app/orgs/${org}/projects`);
    const viaLink = await open(null);
    await viaLink.goto(base + '/login?next=' + encodeURIComponent('/app/settings'));
    await viaLink.getByLabel('Email').fill('ann@x.io'); await viaLink.getByLabel('Password').fill(PW);
    await viaLink.getByRole('button', { name: 'Log in' }).click();
    await viaLink.waitForURL(base + '/app/settings');

    // Account sections live here now; the old URL redirects
    await p.goto(base + '/app/account');
    await p.waitForURL(base + '/app/settings#account');
    await p.locator('#acc-email', { hasText: 'ann@x.io' }).waitFor();
    await p.locator('#reset-link').click();
    await p.getByText('We sent a reset link to ann@x.io. It works once, for 1 hour.').waitFor();
    await t.flush(); assert.ok(t.mail.link('ann@x.io', '/reset-password'));
    // Log out everywhere: this device and the others
    await p.locator('#logout-everywhere').click();
    await p.locator('#modal-ok').click();
    await p.waitForURL(/\/login/);
    await phone.goto(base + '/app'); await phone.waitForURL(/\/login/);
    assert.equal((await t.db.query(`select count(*)::int n from sessions s join users u on u.id = s.user_id where u.email = 'ann@x.io'`)).rows[0].n, 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});
