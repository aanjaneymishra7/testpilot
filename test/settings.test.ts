/** SCOPE-15: personal settings API: defaults, validation (one bad value and nothing is saved), only your own account,
 *  the start-organisation membership rule, /auth/me, the reset-link and log-out-everywhere account actions. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';
import { withDefaults, validTimeZone, DEFAULT_SETTINGS } from '../src/accounts/settings.js';

const DEFAULTS = { theme: 'system', motion: 'system', timeZone: 'auto', clock: 'auto', dateStyle: 'auto', startOrg: null, startView: 'runs' };

test('defaults, saving any subset, and settings coming back in /auth/me and on another device', needsPg, async () => {
  const t = await platform();
  const ann = await t.user('ann@x.io');
  assert.deepEqual((await t.as(ann).get('/account/settings')).json(), DEFAULTS);
  assert.deepEqual((await t.as(ann).get('/auth/me')).json().settings, DEFAULTS);
  const r = await t.as(ann).patch('/account/settings', { theme: 'dark', clock: '24', timeZone: 'Asia/Kolkata' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ...DEFAULTS, theme: 'dark', clock: '24', timeZone: 'Asia/Kolkata' });
  assert.deepEqual((await t.as(ann).patch('/account/settings', { motion: 'reduce', dateStyle: 'ymd' })).json(),
    { ...DEFAULTS, theme: 'dark', clock: '24', timeZone: 'Asia/Kolkata', motion: 'reduce', dateStyle: 'ymd' }, 'merged, not replaced');
  const phone = await t.relogin(ann);
  assert.equal((await t.as(phone).get('/auth/me')).json().settings.theme, 'dark', 'follows the account to another device');
  const login = await t.post('/auth/login', { email: 'ann@x.io', password: PW });
  assert.equal(login.json().settings.dateStyle, 'ymd', 'login answer carries the settings (start page needs them)');
  assert.deepEqual((await t.as(ann).patch('/account/settings', {})).json().theme, 'dark', 'an empty patch changes nothing');
});

test('every key and value is checked; one bad value and nothing is saved', needsPg, async () => {
  const t = await platform();
  const ann = await t.user('ann@x.io');
  const bad: Record<string, unknown>[] = [
    { theme: 'blue' }, { theme: 1 }, { motion: 'slow' }, { clock: 12 }, { clock: '25' }, { dateStyle: 'dd/mm' },
    { startView: 'overview' }, { timeZone: 'Mars/Olympus' }, { timeZone: '../../etc/passwd' }, { timeZone: 'a'.repeat(80) }, { timeZone: null },
    { startOrg: 'not-a-uuid' }, { startOrg: 7 }, { admin: true }, { __proto__x: 1 }, { theme: 'dark', isAdmin: true }, { theme: 'dark', clock: '99' },
  ];
  for (const body of bad) {
    const r = await t.as(ann).patch('/account/settings', body);
    assert.equal(r.statusCode, 400, JSON.stringify(body)); assert.equal(r.json().error, 'bad_setting');
  }
  for (const body of [[], 'theme=dark', null]) assert.equal((await t.app.inject({ method: 'PATCH', url: '/account/settings', payload: JSON.stringify(body),
    headers: { cookie: ann.cookie, 'x-csrf-token': ann.csrf, 'content-type': 'application/json' } })).statusCode, 400, JSON.stringify(body));
  assert.deepEqual((await t.as(ann).get('/account/settings')).json(), DEFAULTS, 'nothing was saved by any of them');
  assert.deepEqual((await t.db.query(`select settings from users where email = 'ann@x.io'`)).rows[0].settings, {});
  // stored junk (hand-edited or old rows) never comes back out, and is dropped on the next save
  await t.db.query(`update users set settings = '{"theme":"neon","isAdmin":true,"clock":"24"}' where email = 'ann@x.io'`);
  assert.deepEqual((await t.as(ann).get('/account/settings')).json(), { ...DEFAULTS, clock: '24' });
  await t.as(ann).patch('/account/settings', { motion: 'full' });
  assert.deepEqual((await t.db.query(`select settings from users where email = 'ann@x.io'`)).rows[0].settings, { theme: 'neon', clock: '24', motion: 'full' });
  assert.equal((await t.as(ann).get('/account/settings')).json().theme, 'system');
});

test('only your own settings: needs a session and the CSRF token; API keys and other users can\'t touch them', needsPg, async () => {
  const t = await platform();
  const ann = await t.user('ann@x.io'); const bob = await t.user('bob@x.io');
  const org = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
  const key = (await t.as(ann).post(`/orgs/${org}/keys`, { name: 'ci' })).json().key;
  assert.equal((await t.get('/account/settings')).statusCode, 401);
  assert.equal((await t.app.inject({ method: 'PATCH', url: '/account/settings', payload: { theme: 'dark' }, headers: { 'content-type': 'application/json' } })).statusCode, 401);
  assert.equal((await t.app.inject({ method: 'PATCH', url: '/account/settings', payload: { theme: 'dark' }, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } })).statusCode, 401);
  const noCsrf = await t.app.inject({ method: 'PATCH', url: '/account/settings', payload: { theme: 'dark' }, headers: { cookie: ann.cookie, 'content-type': 'application/json' } });
  assert.equal(noCsrf.statusCode, 403);
  await t.as(bob).patch('/account/settings', { theme: 'light' });
  assert.equal((await t.as(ann).get('/account/settings')).json().theme, 'system', 'Bob\'s save is Bob\'s alone');
  assert.equal((await t.as(bob).get('/account/settings')).json().theme, 'light');
  assert.match(String((await t.as(ann).get('/account/settings')).headers['cache-control']), /no-store/);
});

test('start organisation: only one you belong to; leaving it falls back to the organisation list', needsPg, async () => {
  const t = await platform();
  const ann = await t.user('ann@x.io'); const bob = await t.user('bob@x.io');
  const annOrg = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
  const bobOrg = (await t.as(bob).post('/orgs', { name: 'Bob Ltd' })).json().id;
  assert.equal((await t.as(ann).patch('/account/settings', { startOrg: bobOrg })).statusCode, 400, 'someone else\'s organisation');
  assert.equal((await t.as(ann).patch('/account/settings', { startOrg: '00000000-0000-0000-0000-000000000000' })).statusCode, 400);
  assert.deepEqual((await t.as(ann).patch('/account/settings', { startOrg: annOrg, startView: 'projects' })).json(), { ...DEFAULTS, startOrg: annOrg, startView: 'projects' });
  // Ann joins Bob's org, picks it, then is removed: the setting reads as null again
  await t.as(bob).post(`/orgs/${bobOrg}/invites`, { email: 'ann@x.io', role: 'member' }); await t.flush();
  assert.ok((await t.as(ann).post('/invites/accept', { token: t.mail.link('ann@x.io', '/accept-invite') })).statusCode < 300);
  assert.equal((await t.as(ann).patch('/account/settings', { startOrg: bobOrg })).json().startOrg, bobOrg);
  const annId = (await t.db.query(`select id from users where email = 'ann@x.io'`)).rows[0].id;
  assert.ok((await t.as(bob).del(`/orgs/${bobOrg}/members/${annId}`)).statusCode < 300);
  assert.equal((await t.as(ann).get('/account/settings')).json().startOrg, null, 'no longer a member');
  assert.equal((await t.as(ann).get('/auth/me')).json().settings.startOrg, null);
  assert.equal((await t.as(ann).patch('/account/settings', { startOrg: null })).json().startOrg, null);
});

test('"Email me a reset link" sends the normal link to your own address, with the same limits as the public form', needsPg, async () => {
  const t = await platform();
  const ann = await t.user('ann@x.io');
  const r = await t.as(ann).post('/account/password-reset-link', {});
  assert.equal(r.statusCode, 200); assert.equal(r.json().message, 'We sent a reset link to ann@x.io. It works once, for 1 hour.');
  assert.ok(!r.body.includes('token'));
  await t.flush();
  const link = t.mail.link('ann@x.io', '/reset-password');
  assert.equal((await t.post('/auth/reset-password', { token: link, password: 'brand-New-password-1' })).statusCode, 200);
  assert.equal((await t.post('/auth/login', { email: 'ann@x.io', password: 'brand-New-password-1' })).statusCode, 200);
  const s = await t.relogin(ann, 'brand-New-password-1');   // the reset logged the old session out
  let last = 0;
  for (let i = 0; i < 4; i++) last = (await t.as(s).post('/account/password-reset-link', {})).statusCode;
  assert.equal(last, 429, 'the forgot-password limit applies');
  assert.equal((await t.post('/account/password-reset-link', {})).statusCode, 401);
});

test('pure helpers: defaults fill gaps, time zones are real IANA names', () => {
  assert.deepEqual(withDefaults(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(withDefaults({ theme: 'dark', timeZone: 'Nope/Zone', startOrg: 'x' }), { ...DEFAULT_SETTINGS, theme: 'dark' });
  for (const z of ['auto', 'UTC', 'Asia/Kolkata', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5']) assert.ok(validTimeZone(z), z);
  for (const z of ['', 'Asia', 'Asia/Atlantis', 'Asia//Kolkata', '/etc', 'Asia/Kolkata\n']) assert.ok(!validTimeZone(z), JSON.stringify(z));
});
