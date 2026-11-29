/** SCOPE-13: invite codes made from the super-admin panel. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';
import { parseBetaCodes } from '../src/accounts/service.js';
process.env.TP_HASH_THREADS = '8';

const ADMIN = 'boss@testpilot.test';
const setup = async (extra: Record<string, unknown> = {}) => {
  const t = await platform({ superAdmins: new Set([ADMIN]), ...extra } as any);
  const boss = await t.user(ADMIN); const ann = await t.user('ann@x.io');
  return { t, boss, ann };
};
const signup = (t: any, email: string, inviteCode?: string) => t.post('/auth/signup', { email, password: PW, ...(inviteCode !== undefined ? { inviteCode } : {}) });
const audit = async (t: any) => (await t.db.query(`select admin_email, action, detail from admin_audit where action like '%invite%' order by id`)).rows;
const ROUTES: Array<[string, string]> = [['GET', '/admin/api/invite-codes'], ['POST', '/admin/api/invite-codes'], ['POST', '/admin/api/invite-codes/ABCDEF/disable'], ['POST', '/admin/api/invite-codes/ABCDEF/enable']];

test('invite-code admin routes: 404 for anyone who is not a verified super admin, CSRF needed, nothing created', needsPg, async () => {
  const { t, boss, ann } = await setup();
  await t.db.query(`insert into invite_codes (code, note, created_by) values ('ABCDEF', 'x', 'seed')`);
  for (const [m, url] of ROUTES) {
    const body = { note: 'sneaky' };
    const anon = await t.app.inject({ method: m as any, url, payload: m === 'POST' ? body : undefined, headers: m === 'POST' ? { 'content-type': 'application/json' } : {} });
    assert.equal(anon.statusCode, 404, `anonymous ${m} ${url}`);
    assert.equal((m === 'GET' ? await t.as(ann).get(url) : await t.as(ann).post(url, body)).statusCode, 404, `ordinary user ${m} ${url}`);
  }
  const noCsrf = await t.app.inject({ method: 'POST', url: '/admin/api/invite-codes', payload: { note: 'no csrf' }, headers: { cookie: boss.cookie, 'content-type': 'application/json' } });
  assert.equal(noCsrf.statusCode, 403);
  assert.deepEqual((await t.db.query(`select code, disabled_at from invite_codes`)).rows, [{ code: 'ABCDEF', disabled_at: null }]);
  assert.deepEqual(await audit(t), []);
});

test('admin makes a code: sign-up becomes invite-only, the code works up to its limit, then turning it off reopens sign-up', needsPg, async () => {
  const { t, boss } = await setup();
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, false);
  assert.equal((await t.as(boss).get('/admin/api/invite-codes')).json().inviteOnly, false);

  const made = await t.as(boss).post('/admin/api/invite-codes', { note: 'Rahul (QA friend)', maxUses: '2' });
  assert.equal(made.statusCode, 200, made.body);
  const code = made.json().code as string;
  assert.match(code, /^TP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, 'random, easy-to-type code');
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, true);

  assert.equal((await signup(t, 'nocode@x.io')).statusCode, 403);
  assert.equal((await signup(t, 'wrong@x.io', 'TP-NOPE-NOPE')).statusCode, 403);
  assert.equal((await signup(t, 'r1@x.io', code.toLowerCase())).statusCode, 202, 'case-insensitive');
  assert.equal((await signup(t, 'r2@x.io', code)).statusCode, 202);
  const third = await signup(t, 'r3@x.io', code); assert.equal(third.statusCode, 403); assert.match(third.json().message, /used up/);

  const list = (await t.as(boss).get('/admin/api/invite-codes')).json();
  assert.equal(list.inviteOnly, true);
  assert.deepEqual(list.codes.map((c: any) => [c.code, c.note, c.accounts, c.maxUses, c.active, c.source, c.createdBy]), [[code, 'Rahul (QA friend)', 2, 2, true, 'admin', ADMIN]]);

  const off = await t.as(boss).post(`/admin/api/invite-codes/${code.toLowerCase()}/disable`, {}); assert.equal(off.statusCode, 200);
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, false, 'no active code left: open again');
  assert.equal((await signup(t, 'open@x.io')).statusCode, 202);
  assert.equal((await t.as(boss).post(`/admin/api/invite-codes/${code}/enable`, {})).statusCode, 200);
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, true);

  assert.deepEqual((await audit(t)).map((r: any) => [r.admin_email, r.action, r.detail.code]),
    [[ADMIN, 'create_invite_code', code], [ADMIN, 'disable_invite_code', code], [ADMIN, 'enable_invite_code', code]]);
});

test('a turned-off code is refused while other codes keep sign-up invite-only; custom codes, limits and duplicates are validated', needsPg, async () => {
  const env = new Map<string, number | null>();   // TP_BETA_CODES; filled after the admin account exists (the helper signs up without a code)
  const { t, boss } = await setup({ betaCodes: env });
  for (const [k, v] of parseBetaCodes('LAUNCH-2026:50')!) env.set(k, v);
  const custom = await t.as(boss).post('/admin/api/invite-codes', { note: 'WhatsApp group', code: ' wa-group-1 ' });
  assert.equal(custom.statusCode, 200); assert.equal(custom.json().code, 'WA-GROUP-1'); assert.equal(custom.json().maxUses, null);
  assert.equal((await t.as(boss).post('/admin/api/invite-codes', { note: 'again', code: 'WA-GROUP-1' })).statusCode, 409);
  assert.equal((await t.as(boss).post('/admin/api/invite-codes', { note: 'clash', code: 'launch-2026' })).statusCode, 409, 'already in TP_BETA_CODES');
  for (const bad of [{ note: '' }, { note: 'x'.repeat(201) }, { note: 'ok', maxUses: 0 }, { note: 'ok', maxUses: '1.5' }, { note: 'ok', maxUses: 100001 }, { note: 'ok', maxUses: '-3' },
    { note: 'ok', code: 'short' }, { note: 'ok', code: 'has space' }, { note: 'ok', code: "x'; drop table users;--" }, { note: 'ok', code: 'A'.repeat(65) }])
    assert.equal((await t.as(boss).post('/admin/api/invite-codes', bad)).statusCode, 400, JSON.stringify(bad).slice(0, 40));
  assert.equal((await t.db.query(`select count(*)::int n from invite_codes`)).rows[0].n, 1);

  assert.equal((await t.as(boss).post('/admin/api/invite-codes/WA-GROUP-1/disable', {})).statusCode, 200);
  assert.equal((await t.get('/auth/signup-options')).json().inviteCodeRequired, true, 'TP_BETA_CODES still on');
  assert.equal((await signup(t, 'late@x.io', 'WA-GROUP-1')).statusCode, 403, 'turned-off code refused');
  assert.equal((await signup(t, 'env@x.io', 'launch-2026')).statusCode, 202, 'settings code still works');
  const envOff = await t.as(boss).post('/admin/api/invite-codes/LAUNCH-2026/disable', {});
  assert.equal(envOff.statusCode, 404); assert.match(envOff.json().message, /server settings/);
  assert.equal((await t.as(boss).post('/admin/api/invite-codes/NOT-A-CODE/disable', {})).statusCode, 404);

  const list = (await t.as(boss).get('/admin/api/invite-codes')).json();
  assert.deepEqual(list.codes.map((c: any) => [c.code, c.source, c.active, c.accounts]), [['WA-GROUP-1', 'admin', false, 0], ['LAUNCH-2026', 'settings', true, 1]]);
  assert.equal(list.inviteOnly, true, 'the panel says invite-only: the settings code is still on');
});

test('turning a code off during a sign-up wins: the in-flight sign-up is refused, and racing sign-ups never pass the limit', needsPg, async () => {
  const { t, boss } = await setup();
  const code = (await t.as(boss).post('/admin/api/invite-codes', { note: 'race', maxUses: 3 })).json().code;
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => signup(t, `racer${i}@x.io`, code)));
  assert.equal(results.filter((r: any) => r.statusCode === 202).length, 3);
  assert.equal((await t.db.query(`select count(*)::int n from beta_signups where code = $1`, [code])).rows[0].n, 3);
  // Turned off WHILE a sign-up is in progress: hold the per-code lock, start the sign-up (passes the first check, then waits
  // for the lock), turn the code off, release. The check inside the transaction must refuse it.
  const c2 = (await t.as(boss).post('/admin/api/invite-codes', { note: 'flip' })).json().code;
  const hold = await t.db.connect();
  try {
    await hold.query('BEGIN'); await hold.query(`SELECT pg_advisory_xact_lock(hashtext('beta:' || $1))`, [c2]);
    const pending = signup(t, 'flip@x.io', c2);
    for (let i = 0; i < 100; i++) {   // wait until the sign-up is blocked on the lock
      const w = (await t.db.query(`select count(*)::int n from pg_locks where locktype = 'advisory' and not granted`)).rows[0].n;
      if (w > 0) break; await new Promise(r => setTimeout(r, 20));
    }
    await t.db.query(`update invite_codes set disabled_at = now() where code = $1`, [c2]);
    await hold.query('COMMIT');
    const r = await pending;
    assert.equal(r.statusCode, 403, r.body);
  } finally { hold.release(); }
  assert.equal((await t.db.query(`select count(*)::int n from users where email = 'flip@x.io'`)).rows[0].n, 0);
});
