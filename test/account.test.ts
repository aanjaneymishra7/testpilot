/** SCOPE-12: the Account page: details, devices, change password, delete account. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';

const NEW = 'brand-New-horse-77';

test('account shows my details, orgs and devices; logged out gets 401; another person\'s devices can\'t be touched', needsPg, async () => {
  const t = await platform();
  assert.equal((await t.get('/account')).statusCode, 401);
  const a = await t.user('ann@x.io'); const a2 = await t.relogin(a);   // second device
  const org = (await t.as(a).post('/orgs', { name: 'Ann Co' })).json().id;
  const b = await t.user('bob@x.io');
  const acc = (await t.as(a).get('/account')).json();
  assert.equal(acc.email, 'ann@x.io'); assert.equal(acc.emailVerified, true);
  assert.deepEqual(acc.orgs.map((o: any) => [o.id, o.name, o.role]), [[org, 'Ann Co', 'owner']]);
  assert.equal(acc.sessions.length, 2); assert.equal(acc.sessions.filter((s: any) => s.current).length, 1);
  assert.ok(acc.sessions.every((s: any) => /^[0-9a-f]{16}$/.test(s.id)), 'only a short id, never the token');
  assert.ok(!JSON.stringify(acc).includes(a.cookie.split('=')[1]));
  const other = acc.sessions.find((s: any) => !s.current).id;
  // bob can't log out ann's device
  assert.equal((await t.as(b).post(`/account/sessions/${other}/logout`, {})).statusCode, 404);
  assert.equal((await t.as(a2).get('/orgs')).statusCode, 200);
  for (const bad of ['zz', "' OR 1=1--", 'a'.repeat(40)]) assert.equal((await t.as(a).post(`/account/sessions/${encodeURIComponent(bad)}/logout`, {})).statusCode, 404);
  assert.equal((await t.as(a).post(`/account/sessions/${other}/logout`, {})).statusCode, 204);
  assert.equal((await t.as(a2).get('/orgs')).statusCode, 401, 'that device is logged out');
  assert.equal((await t.as(a).get('/orgs')).statusCode, 200, 'this one is not');
  const a3 = await t.relogin(a);
  assert.match((await t.as(a).post('/account/logout-others', {})).json().message, /1 other device/);
  assert.equal((await t.as(a3).get('/orgs')).statusCode, 401);
  assert.equal((await t.as(a).get('/orgs')).statusCode, 200);
  const noCsrf = await t.app.inject({ method: 'POST', url: '/account/logout-others', payload: {}, headers: { cookie: a.cookie, 'content-type': 'application/json' } });
  assert.equal(noCsrf.statusCode, 403);
});

test('change password: needs the current one, rejects weak ones, logs out other devices, emails, and is rate-limited', needsPg, async () => {
  const t = await platform();
  const a = await t.user('ann@x.io'); const a2 = await t.relogin(a);
  const wrong = await t.as(a).post('/account/password', { currentPassword: 'nope-Nope-12345', newPassword: NEW });
  assert.equal(wrong.statusCode, 403); assert.match(wrong.json().message, /current password is wrong/);
  assert.equal((await t.as(a).post('/account/password', { currentPassword: PW, newPassword: 'short' })).statusCode, 400);
  t.mail.sent.length = 0;
  const ok = await t.as(a).post('/account/password', { currentPassword: PW, newPassword: NEW });
  assert.equal(ok.statusCode, 200, ok.body); assert.match(ok.json().message, /1 other device was logged out/);
  assert.equal((await t.as(a2).get('/orgs')).statusCode, 401); assert.equal((await t.as(a).get('/orgs')).statusCode, 200);
  await t.flush(); assert.ok(t.mail.sent.some(m => m.to === 'ann@x.io' && /password was changed/.test(m.subject)));
  assert.equal((await t.post('/auth/login', { email: 'ann@x.io', password: PW })).statusCode, 401);
  assert.equal((await t.post('/auth/login', { email: 'ann@x.io', password: NEW })).statusCode, 200);
  // 10 wrong guesses per 15 minutes (one used above), then refused even with the right password
  for (let i = 0; i < 9; i++) assert.equal((await t.as(a).post('/account/password', { currentPassword: 'guess-Guess-' + i + '0000', newPassword: 'another-Horse-99' })).statusCode, 403);
  assert.equal((await t.as(a).post('/account/password', { currentPassword: NEW, newPassword: 'another-Horse-99' })).statusCode, 429);
});

test('delete account: confirm email + password; blocked while sole owner of a shared org; deletes my solo orgs, keeps shared ones', needsPg, async () => {
  const t = await platform();
  const a = await t.user('ann@x.io'); const b = await t.user('bob@x.io');
  const solo = (await t.as(a).post('/orgs', { name: 'Ann Solo' })).json().id;
  const shared = (await t.as(a).post('/orgs', { name: 'Shared Co' })).json().id;
  const bobs = (await t.as(b).post('/orgs', { name: 'Bob Co' })).json().id;
  await t.db.query(`insert into memberships (org_id, user_id, role) values ($1,$2,'member'), ($3,$4,'member')`, [shared, b.id, bobs, a.id]);
  const acc = (await t.as(a).get('/account')).json();
  assert.deepEqual(acc.deletion, { blockedBy: ['Shared Co'], deletesOrgs: ['Ann Solo'] });
  assert.equal((await t.as(a).post('/account/delete', { confirmEmail: 'bob@x.io', password: PW })).statusCode, 400);
  assert.equal((await t.as(a).post('/account/delete', { confirmEmail: 'ann@x.io', password: 'wrong-Horse-12345' })).statusCode, 403);
  const blocked = await t.as(a).post('/account/delete', { confirmEmail: 'ann@x.io', password: PW });
  assert.equal(blocked.statusCode, 409); assert.match(blocked.json().message, /only owner of "Shared Co"/);
  assert.equal((await t.db.query(`select count(*)::int n from users where email = 'ann@x.io'`)).rows[0].n, 1, 'nothing deleted');
  await t.db.query(`update memberships set role = 'owner' where org_id = $1 and user_id = $2`, [shared, b.id]);
  const del = await t.as(a).post('/account/delete', { confirmEmail: ' ANN@x.io ', password: PW });
  assert.equal(del.statusCode, 200, del.body); assert.deepEqual(del.json().deletedOrgs, ['Ann Solo']);
  assert.equal((await t.db.query(`select count(*)::int n from users where email = 'ann@x.io'`)).rows[0].n, 0);
  assert.equal((await t.db.query(`select count(*)::int n from orgs where id = $1`, [solo])).rows[0].n, 0, 'solo org gone');
  assert.equal((await t.db.query(`select count(*)::int n from orgs where id = ANY($1::uuid[])`, [[shared, bobs]])).rows[0].n, 2, 'shared orgs stay');
  assert.equal((await t.as(a).get('/account')).statusCode, 401, 'logged out');
  assert.equal((await t.as(b).get(`/orgs/${shared}`)).statusCode, 200);
});
