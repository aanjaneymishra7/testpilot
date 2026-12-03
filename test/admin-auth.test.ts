/** SCOPE-14: admins are separate accounts. Login (password + authenticator code), sessions, the one-time password gate,
 *  managing admins, and support.sh create-admin / reset-admin / list-admins. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { needsPg, ADMIN_URL } from './helpers/pg.js';
import { platform, ADMIN_PW } from './helpers/platform.js';
import { totp } from '../src/otp/totp.js';

const audit = async (t: any) => (await t.db.query(`select admin_email, action, target_kind, detail from admin_audit order by id`)).rows;
const cookieOf = (r: any) => String(r.headers['set-cookie']).split(';')[0];

test('login needs the right password AND a fresh authenticator code; every failure looks the same and takes as long', needsPg, async () => {
  const t = await platform();
  const c = await (t as any).adminAuth.create('Boss@TestPilot.test', 'test');
  assert.equal(c.email, 'boss@testpilot.test');
  const row = (await t.db.query(`select password_hash, totp_enc, must_change_password from platform_admins`)).rows[0];
  assert.match(row.password_hash, /^scrypt\$/); assert.equal(row.must_change_password, true);
  assert.ok(!row.totp_enc.toString('latin1').includes(c.totpSecret), 'the authenticator secret is encrypted at rest');
  const good = () => t.code(c.totpSecret);
  const tries = [
    { email: c.email, password: 'wrong-password-123', code: good() },
    { email: c.email, password: c.password, code: '000000' },
    { email: c.email, password: c.password },
    { email: 'nobody@testpilot.test', password: c.password, code: good() },
    { email: c.email, password: c.password, code: totp(c.totpSecret, { time: t.clock.t - 120_000 }) },   // an old code
  ];
  for (const body of tries) {
    const start = performance.now();
    const r = await t.post('/admin/api/login', body);
    assert.ok(performance.now() - start >= 390, 'minimum time');
    assert.equal(r.statusCode, 401, JSON.stringify(body)); assert.deepEqual(r.json(), { error: 'invalid', message: 'Wrong email, password or code.' });
    assert.equal(r.headers['set-cookie'], undefined);
  }
  const code = good();
  const ok = await t.post('/admin/api/login', { email: ' BOSS@testpilot.test ', password: c.password, code });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.match(String(ok.headers['set-cookie']), /^__Host-tp_admin=[A-Za-z0-9_-]{40,}; Path=\/; HttpOnly; SameSite=Strict; Secure$/);
  assert.equal(ok.json().mustChangePassword, true);
  const again = await t.post('/admin/api/login', { email: c.email, password: c.password, code });
  assert.equal(again.statusCode, 401, 'the same code can\'t be used twice');
  // no customer session came with it
  assert.equal((await t.app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: cookieOf(ok) } })).statusCode, 401);
  const log = await audit(t);
  assert.equal(log.filter((a: any) => a.action === 'admin_login_failed').length, tries.length + 1);
  assert.ok(log.some((a: any) => a.action === 'admin_login_failed' && a.admin_email === 'nobody@testpilot.test'));
  assert.equal(log.filter((a: any) => a.action === 'admin_login').length, 1);
});

test('5 failures per email (or 10 per address) in 15 minutes lock login, even with the right password and code', needsPg, async () => {
  const t = await platform();
  const c = await (t as any).adminAuth.create('boss@testpilot.test', 'test');
  for (let i = 0; i < 5; i++) assert.equal((await t.post('/admin/api/login', { email: c.email, password: 'nope-nope-nope', code: '123456' })).statusCode, 401);
  const locked = await t.adminLogin(c.email, c.totpSecret, c.password);
  assert.equal(locked.statusCode, 429);
  t.clock.t += 16 * 60_000;
  assert.equal((await t.adminLogin(c.email, c.totpSecret, c.password)).statusCode, 200, 'the window passes');
  // per address: 10 failures on many emails
  const t2 = await platform();
  const c2 = await (t2 as any).adminAuth.create('b2@testpilot.test', 'test');
  for (let i = 0; i < 10; i++) await t2.post('/admin/api/login', { email: `x${i}@testpilot.test`, password: 'nope-nope-nope', code: '123456' });
  assert.equal((await t2.adminLogin(c2.email, c2.totpSecret, c2.password)).statusCode, 429);
});

test('a one-time password must be changed before anything else works; changing it ends the other sessions', needsPg, async () => {
  const t = await platform();
  const c = await (t as any).adminAuth.create('boss@testpilot.test', 'test');
  const s1 = await t.adminLogin(c.email, c.totpSecret, c.password); const s2 = await t.adminLogin(c.email, c.totpSecret, c.password);
  const a = { cookie: cookieOf(s1), csrf: s1.json().csrfToken, email: c.email, id: c.id, admin: true };
  const b = { cookie: cookieOf(s2), csrf: s2.json().csrfToken, email: c.email, id: c.id, admin: true };
  for (const url of ['/admin/api/overview', '/admin/api/users', '/admin/api/admins', '/admin/api/audit']) {
    const r = await t.as(a).get(url); assert.equal(r.statusCode, 403, url); assert.equal(r.json().error, 'password_change_required');
  }
  assert.equal((await t.as(a).post('/admin/api/admins', { email: 'x@y.io', reason: 'sneaking past the gate' })).statusCode, 403);
  assert.equal((await t.as(a).get('/admin/api/me')).json().mustChangePassword, true);
  assert.equal((await t.as(a).post('/admin/api/me/password', { current: 'wrong-one-here', next: ADMIN_PW })).statusCode, 403);
  assert.equal((await t.as(a).post('/admin/api/me/password', { current: c.password, next: 'short' })).statusCode, 400);
  assert.equal((await t.as(a).post('/admin/api/me/password', { current: c.password, next: c.password })).statusCode, 400, 'must be a new password');
  assert.equal((await t.as(a).post('/admin/api/me/password', { current: c.password, next: ADMIN_PW })).statusCode, 200);
  assert.equal((await t.as(a).get('/admin/api/overview')).statusCode, 200);
  assert.equal((await t.as(b).get('/admin/api/me')).statusCode, 401, 'the other session ended');
  assert.equal((await t.adminLogin(c.email, c.totpSecret, c.password)).statusCode, 401, 'the one-time password is gone');
  assert.equal((await t.adminLogin(c.email, c.totpSecret, ADMIN_PW)).statusCode, 200);
  assert.ok((await audit(t)).some((x: any) => x.action === 'admin_change_password'));
});

test('sessions end after 30 idle minutes, 8 hours after login, on logout, and when the admin is turned off', needsPg, async () => {
  const t = await platform();
  const boss = await t.admin('boss@testpilot.test'); const ann = await t.admin('ann@testpilot.test');
  assert.equal((await t.as(boss).get('/admin/api/overview')).statusCode, 200);
  t.clock.t += 29 * 60_000; assert.equal((await t.as(boss).get('/admin/api/overview')).statusCode, 200, '29 idle minutes: still in');
  t.clock.t += 31 * 60_000; assert.equal((await t.as(boss).get('/admin/api/overview')).statusCode, 404, '31 idle minutes: out');
  const r = await t.adminLogin(boss.email, boss.secret); const s = { ...boss, cookie: cookieOf(r), csrf: r.json().csrfToken };
  for (let i = 0; i < 19; i++) { t.clock.t += 25 * 60_000; assert.equal((await t.as(s).get('/admin/api/me')).statusCode, 200, `active at ${(i + 1) * 25} min`); }
  t.clock.t += 25 * 60_000; assert.equal((await t.as(s).get('/admin/api/me')).statusCode, 401, 'past 8 hours, even while active');
  const r2 = await t.adminLogin(boss.email, boss.secret); const s2 = { ...boss, cookie: cookieOf(r2), csrf: r2.json().csrfToken };
  const out = await t.as(s2).post('/admin/api/logout');
  assert.equal(out.statusCode, 204); assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
  assert.equal((await t.as(s2).get('/admin/api/me')).statusCode, 401);
  // turned off by another admin: thrown out at once and can't log in
  const r3 = await t.adminLogin(boss.email, boss.secret); const s3 = { ...boss, cookie: cookieOf(r3), csrf: r3.json().csrfToken };
  const a3 = await t.adminLogin(ann.email, ann.secret); const annS = { ...ann, cookie: cookieOf(a3), csrf: a3.json().csrfToken };
  assert.equal((await t.as(annS).post(`/admin/api/admins/${boss.id}/disable`, { reason: 'Left the company' })).statusCode, 200);
  assert.equal((await t.as(s3).get('/admin/api/overview')).statusCode, 404);
  assert.equal((await t.adminLogin(boss.email, boss.secret)).statusCode, 401);
  assert.equal((await t.as(annS).post(`/admin/api/admins/${boss.id}/enable`, { reason: 'Came back' })).statusCode, 200);
  assert.equal((await t.adminLogin(boss.email, boss.secret)).statusCode, 200);
});

test('admins add, turn off and reset admins; not yourself, never the last one; credentials shown once; all audited', needsPg, async () => {
  const t = await platform();
  const boss = await t.admin('boss@testpilot.test');
  const cust = await t.user('cust@x.io');
  assert.equal((await t.as(cust).get('/admin/api/admins')).statusCode, 404);
  assert.equal((await t.as(boss).post('/admin/api/admins', { email: 'new@testpilot.test' })).statusCode, 400, 'reason needed');
  assert.equal((await t.as(boss).post('/admin/api/admins', { email: 'not an email', reason: 'Second admin for support' })).statusCode, 400);
  const made = await t.as(boss).post('/admin/api/admins', { email: 'New@TestPilot.test', reason: 'Second admin for support' });
  assert.equal(made.statusCode, 200, made.body);
  const c = made.json();
  assert.equal(c.email, 'new@testpilot.test'); assert.match(c.password, /^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){3}$/); assert.match(c.totpSecret, /^[A-Z2-7]{32}$/);
  assert.match(c.otpauth, /^otpauth:\/\/totp\/TestPilot%20Admin%3Anew%40testpilot\.test\?secret=[A-Z2-7]{32}&issuer=TestPilot%20Admin/);
  assert.equal((await t.as(boss).post('/admin/api/admins', { email: 'new@testpilot.test', reason: 'Second admin again' })).statusCode, 409);
  const list = (await t.as(boss).get('/admin/api/admins')).json().admins;
  assert.deepEqual(list.map((a: any) => [a.email, a.created_by, !!a.disabled_at]), [['boss@testpilot.test', 'test', false], ['new@testpilot.test', 'boss@testpilot.test', false]]);
  assert.ok(!JSON.stringify(list).includes(c.password) && !JSON.stringify(list).includes(c.totpSecret), 'never listed again');
  const live = await t.adminLogin(c.email, c.totpSecret, c.password);
  assert.equal(live.statusCode, 200, 'the new admin can log in');
  const liveS = { cookie: cookieOf(live), csrf: live.json().csrfToken, email: c.email, id: c.id, admin: true };
  // rules
  const self = await t.as(boss).post(`/admin/api/admins/${boss.id}/disable`, { reason: 'Locking myself out' });
  assert.equal(self.statusCode, 403);
  assert.equal((await t.as(boss).post(`/admin/api/admins/${boss.id}/reset`, { reason: 'Reset myself' })).statusCode, 403);
  assert.equal((await t.as(boss).post(`/admin/api/admins/${c.id}/disable`, { reason: 'Testing turn off' })).statusCode, 200);
  // boss is now the only active admin: the database refuses to turn the last one off even by another path
  await assert.rejects((t as any).adminAuth.setDisabled(c.id, boss.id, true), /last active admin/);
  // reset: new credentials, old ones dead, logged out
  await t.as(boss).post(`/admin/api/admins/${c.id}/enable`, { reason: 'Back on for the reset' });
  const again = await t.adminLogin(c.email, c.totpSecret, c.password);
  const againS = { cookie: cookieOf(again), csrf: again.json().csrfToken, email: c.email, id: c.id, admin: true };
  assert.equal((await t.as(againS).get('/admin/api/me')).statusCode, 200);
  const rs = await t.as(boss).post(`/admin/api/admins/${c.id}/reset`, { reason: 'Lost their phone' });
  assert.equal(rs.statusCode, 200);
  assert.equal((await t.as(againS).get('/admin/api/me')).statusCode, 401, 'a reset logs them out at once');
  void liveS;
  assert.notEqual(rs.json().password, c.password); assert.notEqual(rs.json().totpSecret, c.totpSecret);
  assert.equal((await t.adminLogin(c.email, c.totpSecret, c.password)).statusCode, 401, 'old credentials gone');
  assert.equal((await t.adminLogin(c.email, rs.json().totpSecret, rs.json().password)).statusCode, 200);
  for (const bad of ['nope', '00000000-0000-0000-0000-000000000000']) assert.equal((await t.as(boss).post(`/admin/api/admins/${bad}/disable`, { reason: 'Nobody home here' })).statusCode, 404);
  const acts = (await audit(t)).filter((a: any) => a.target_kind === 'admin' && !/login|password/.test(a.action)).map((a: any) => [a.action, a.detail.email]);
  assert.deepEqual(acts, [['create_admin', 'new@testpilot.test'], ['disable_admin', 'new@testpilot.test'], ['enable_admin', 'new@testpilot.test'], ['reset_admin', 'new@testpilot.test']]);
  assert.ok(!JSON.stringify(await audit(t)).includes(c.password), 'passwords never reach the audit log');
});

test('support.sh: create-admin prints working one-time credentials; reset-admin replaces them; list-admins lists', needsPg, async () => {
  const t = await platform();
  const db = (await t.db.query(`select current_database() d`)).rows[0].d;
  const key = '11'.repeat(32);
  const t2 = await platform();   // only for its helpers: the CLI writes into t's database
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'scripts/support.ts', ...args],
    { env: { ...process.env, DATABASE_URL: ADMIN_URL.replace('/postgres?', `/${db}?`), TP_SECRET_KEY: key }, encoding: 'utf8' });
  const out = run('create-admin', 'Owner@TestPilot.test');
  assert.match(out, /Admin created: owner@testpilot\.test/);
  const pw = /One-time password:\s+(\S+)/.exec(out)![1], secret = /Authenticator key:\s+([A-Z2-7 ]+)/.exec(out)![1].replace(/ /g, '');
  // log in through a platform that uses the same secret key and database
  const { buildPlatform } = await import('../src/platform/app.js');
  const { SecretBox } = await import('../src/platform/secrets.js');
  const { MemoryMailer } = await import('../src/accounts/mailer.js');
  const p = await buildPlatform({ db: t.db, mailer: new MemoryMailer(), appUrl: 'https://app.test', secretBox: new SecretBox(key), outRoot: t.outRoot });
  const login = (password: string, s: string) => p.app.inject({ method: 'POST', url: '/admin/api/login', payload: { email: 'owner@testpilot.test', password, code: totp(s) }, headers: { 'content-type': 'application/json' } });
  assert.equal((await login(pw, secret)).statusCode, 200);
  assert.throws(() => run('create-admin', 'owner@testpilot.test'), /already an admin/);
  const out2 = run('reset-admin', 'owner@testpilot.test');
  const pw2 = /One-time password:\s+(\S+)/.exec(out2)![1], secret2 = /Authenticator key:\s+([A-Z2-7 ]+)/.exec(out2)![1].replace(/ /g, '');
  assert.notEqual(pw2, pw);
  await new Promise(r => setTimeout(r, 31_000));   // the next time step, so the new code is fresh
  assert.equal((await login(pw, secret)).statusCode, 401);
  assert.equal((await login(pw2, secret2)).statusCode, 200);
  assert.match(run('list-admins'), /"email": "owner@testpilot\.test"/);
  assert.throws(() => run('reset-admin', 'ghost@testpilot.test'), /No such admin/);
  assert.deepEqual((await t.db.query(`select admin_email, action from admin_audit where admin_email = 'server' order by id`)).rows.map((r: any) => r.action), ['create_admin', 'reset_admin']);
  void t2;
});

test('an admin who is also logged in as a customer in the same browser can still use the console', needsPg, async () => {
  const t = await platform();
  const boss = await t.admin('boss@testpilot.test');
  const me = await t.user('boss@testpilot.test');   // the same person's customer account
  const ann = await t.user('ann@x.io');
  const both = { cookie: boss.cookie + '; ' + me.cookie, 'x-admin-csrf': boss.csrf, 'content-type': 'application/json' };
  const r = await t.app.inject({ method: 'POST', url: `/admin/api/users/${ann.id}/logout`, payload: { reason: 'Both cookies present' }, headers: both });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await t.as(me).get('/orgs')).statusCode, 200, 'their customer session is untouched');
});
