// SCOPE-19: sign-up is open to everyone; the invite-code system is gone (its old tables are kept, untouched).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';

test('open sign-up: no code needed, a leftover code is ignored, the old endpoints are gone', needsPg, async () => {
  const t = await platform();
  try {
    // someone made invite codes during the beta: they no longer gate anything
    await t.db.query(`INSERT INTO invite_codes (code, note, max_uses, created_by) VALUES ('OLD-CODE-1', 'beta', 1, 'boss@testpilot.test')`);
    const signup = (email: string, extra: any = {}) => t.post('/auth/signup', { email, password: PW, passwordConfirm: PW, name: 'Someone', orgName: 'Their Team', ...extra });

    assert.equal((await signup('first@x.io')).statusCode, 202, 'no code needed');
    assert.equal((await signup('second@x.io', { inviteCode: 'OLD-CODE-1' })).statusCode, 202, 'an old code is accepted and ignored');
    assert.equal((await signup('third@x.io', { inviteCode: 'NOT-A-CODE' })).statusCode, 202, 'a wrong code makes no difference');
    assert.equal((await t.db.query(`SELECT count(*)::int n FROM beta_signups`)).rows[0].n, 0, 'nothing is written to the old tables');

    // each account works end to end
    await t.flush();
    assert.equal((await t.post('/auth/verify-email', { token: t.mail.link('third@x.io', '/verify-email') })).statusCode, 200);
    assert.equal((await t.post('/auth/login', { email: 'third@x.io', password: PW })).statusCode, 200);

    assert.equal((await t.get('/auth/signup-options')).statusCode, 404, 'the "is a code needed?" endpoint is gone');
    const boss = await t.admin('boss@testpilot.test');
    assert.equal((await t.as(boss).get('/admin/api/invite-codes')).statusCode, 404);
    assert.equal((await t.as(boss).post('/admin/api/invite-codes', { note: 'x' })).statusCode, 404);
    const overview = (await t.as(boss).get('/admin/api/overview')).json();
    assert.equal('betaCodes' in overview, false);
  } finally { await t.app.close(); }
});

test('open sign-up: the per-network limit still applies', needsPg, async () => {
  const t = await platform();
  try {
    let limited = false;
    for (let i = 0; i < 40 && !limited; i++) limited = (await t.post('/auth/signup', { email: `p${i}@x.io`, password: PW })).statusCode === 429;
    assert.ok(limited, 'too many sign-ups from one network are refused');
  } finally { await t.app.close(); }
});

test('open sign-up: no invite-code wording or setting left in the app', () => {
  const app = readFileSync('src/dashboard/static/app.js', 'utf8'), admin = readFileSync('src/dashboard/static/admin.js', 'utf8');
  assert.doesNotMatch(app, /inviteCode|signup-options|private beta/);
  assert.doesNotMatch(admin, /invite-codes|Invite codes/);
  assert.doesNotMatch(readFileSync('deploy/setup.sh', 'utf8'), /TP_BETA_CODES/);
});
