/** SCOPE-11: private beta invite codes on signup. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';
import { parseBetaCodes } from '../src/accounts/service.js';
process.env.TP_HASH_THREADS = '8';   // hash in parallel so concurrent signups really race (the pool starts on first use)

test('TP_BETA_CODES parsing: codes are case-insensitive, optional use limits, clear errors', () => {
  assert.equal(parseBetaCodes(undefined), undefined); assert.equal(parseBetaCodes('  '), undefined);
  assert.deepEqual([...parseBetaCodes('launch-2026:50, FRIENDS-ABCD')!], [['LAUNCH-2026', 50], ['FRIENDS-ABCD', null]]);
  for (const bad of ['short', 'has space here', 'LAUNCH-2026:0', 'LAUNCH-2026:-1', 'LAUNCH-2026:x', 'A-B-C-D:1:2', 'bad/char!!'])
    assert.throws(() => parseBetaCodes(bad), /TP_BETA_CODES/, bad);
});

const signup = (t: any, email: string, inviteCode?: string) => t.post('/auth/signup', { email, password: PW, ...(inviteCode !== undefined ? { inviteCode } : {}) });
const users = async (t: any) => (await t.db.query(`select email from users order by email`)).rows.map((r: any) => r.email);

test('no codes configured: signup is open, as before', needsPg, async () => {
  const t = await platform();
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, false);
  assert.equal((await signup(t, 'a@x.io')).statusCode, 202);
  assert.deepEqual(await users(t), ['a@x.io']);
});

test('beta on: a valid code is required (case-insensitive) and recorded; wrong or missing codes create nothing', needsPg, async () => {
  const t = await platform({ betaCodes: parseBetaCodes('LAUNCH-2026,TWO-ONLY:2') });
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, true);
  const none = await signup(t, 'a@x.io'); assert.equal(none.statusCode, 403); assert.match(none.json().message, /private beta/);
  const wrong = await signup(t, 'a@x.io', 'LAUNCH-2025'); assert.equal(wrong.statusCode, 403); assert.match(wrong.json().message, /isn't valid/);
  assert.deepEqual(await users(t), []);
  assert.equal((await signup(t, 'a@x.io', ' launch-2026 ')).statusCode, 202);
  await t.flush(); assert.ok(t.mail.link('a@x.io', '/verify-email'), 'verification email sent');
  assert.deepEqual((await t.db.query(`select code from beta_signups`)).rows, [{ code: 'LAUNCH-2026' }]);
  assert.equal((await signup(t, 'big' + 'x'.repeat(200) + '@x.io', 'A'.repeat(101))).statusCode, 400, 'oversized code rejected by the schema');
});

test('use limits hold, also under concurrency; an existing email does not use up a place', needsPg, async () => {
  const t = await platform({ betaCodes: parseBetaCodes('TWO-ONLY:2,ONE-SHOT:1') });
  assert.equal((await signup(t, 'a@x.io', 'TWO-ONLY')).statusCode, 202);
  assert.equal((await signup(t, 'a@x.io', 'TWO-ONLY')).statusCode, 202, 'same answer for an existing email…');
  assert.equal((await signup(t, 'b@x.io', 'TWO-ONLY')).statusCode, 202, '…and it did not use the second place');
  const full = await signup(t, 'c@x.io', 'TWO-ONLY'); assert.equal(full.statusCode, 403); assert.match(full.json().message, /used up/);
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => signup(t, `p${i}@x.io`, 'ONE-SHOT')));
  assert.equal(rs.filter(r => r.statusCode === 202).length, 1, rs.map(r => r.statusCode).join(','));
  assert.equal((await t.db.query(`select count(*)::int n from beta_signups where code = 'ONE-SHOT'`)).rows[0].n, 1);
  assert.equal((await t.db.query(`select count(*)::int n from users where email like 'p%@x.io'`)).rows[0].n, 1);
});

test('people invited to an organisation can sign up without a code (only while the invite is pending)', needsPg, async () => {
  const t = await platform({ betaCodes: parseBetaCodes('LAUNCH-2026') });
  const ann = await t.user('ann@x.io').catch(() => null);
  assert.equal(ann, null, 'the test helper signs up without a code: refused');
  assert.equal((await signup(t, 'ann@x.io', 'LAUNCH-2026')).statusCode, 202); await t.flush();
  await t.post('/auth/verify-email', { token: t.mail.link('ann@x.io', '/verify-email') });
  const lr = await t.post('/auth/login', { email: 'ann@x.io', password: PW });
  const a = { cookie: String(lr.headers['set-cookie']).split(';')[0], csrf: lr.json().csrfToken, email: 'ann@x.io', id: lr.json().user.id };
  const org = (await t.as(a).post('/orgs', { name: 'A' })).json().id;
  await t.as(a).post(`/orgs/${org}/invites`, { email: 'bob@x.io' });
  await t.as(a).post(`/orgs/${org}/invites`, { email: 'old@x.io' });
  await t.db.query(`update invites set expires_at = $1 where email = 'old@x.io'`, [new Date(t.clock.t - 60_000)]);   // the app's clock
  assert.equal((await signup(t, 'BOB@x.io')).statusCode, 202, 'invited teammate');
  assert.equal((await signup(t, 'old@x.io')).statusCode, 403, 'expired invite does not count');
  assert.equal((await signup(t, 'eve@x.io')).statusCode, 403);
  assert.equal((await t.db.query(`select count(*)::int n from beta_signups`)).rows[0].n, 1, 'invited signups use no code');
});

test('guessing codes is rate-limited like any signup (20 per network per hour)', needsPg, async () => {
  const t = await platform({ betaCodes: parseBetaCodes('LAUNCH-2026') });
  for (let i = 0; i < 20; i++) assert.equal((await signup(t, `g${i}@x.io`, `GUESS-${1000 + i}`)).statusCode, 403);
  assert.equal((await signup(t, 'g99@x.io', 'LAUNCH-2026')).statusCode, 429, 'even the right code is refused once the network is over its limit');
});

test('a limited code is taken under a lock: a second signup waits until the first one finishes', needsPg, async () => {
  const t = await platform({ betaCodes: parseBetaCodes('ONE-SHOT:1') });
  const holder = await t.db.connect();
  try {
    await holder.query('BEGIN'); await holder.query(`SELECT pg_advisory_xact_lock(hashtext('beta:' || 'ONE-SHOT'))`);
    const pending = signup(t, 'w@x.io', 'ONE-SHOT');
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual(await users(t), [], 'signup is waiting for the lock');
    await holder.query('COMMIT');
    assert.equal((await pending).statusCode, 202);
  } finally { holder.release(); }
});
