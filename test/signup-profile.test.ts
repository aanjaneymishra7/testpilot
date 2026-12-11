// SCOPE-18: name, organisation and password confirmation at sign-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, needsPg } from './helpers/pg.js';
import { buildPlatform } from '../src/platform/app.js';
import { MemoryMailer } from '../src/accounts/mailer.js';

const PW = 'correct-Horse-battery-9';

async function setup() {
  const db = await freshDb();
  const mail = new MemoryMailer();
  const { app, accounts } = await buildPlatform({ db, mailer: mail, appUrl: 'https://app.test', now: () => new Date('2026-12-11T10:00:00Z') });
  const post = (url: string, payload: any, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json', ...headers } });
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
  const verifyLink = async (email: string) => { await accounts.flush(); const t = mail.link(email, '/verify-email'); assert.ok(t, 'verification link sent'); return t!; };
  const login = async (email: string) => {
    const r = await post('/auth/login', { email, password: PW }); assert.equal(r.statusCode, 200);
    return { cookie: String(r.headers['set-cookie']).split(';')[0], csrf: r.json().csrfToken as string, me: r.json() };
  };
  const user = async (email: string) => (await db.query(`SELECT id, name, signup_org_name FROM users WHERE email = $1`, [email])).rows[0];
  const ownedOrgs = async (email: string) => (await db.query(`SELECT o.name, m.role FROM memberships m JOIN orgs o ON o.id = m.org_id JOIN users u ON u.id = m.user_id WHERE u.email = $1 ORDER BY o.created_at`, [email])).rows;
  return { db, app, post, get, verifyLink, login, user, ownedOrgs };
}

test('sign-up with a name and organisation: the org is created on confirmation, once', needsPg, async () => {
  const t = await setup();
  try {
    const r = await t.post('/auth/signup', { email: 'asha@x.io', password: PW, passwordConfirm: PW, name: '  Asha   Verma ', orgName: 'Kettle & Leaf' });
    assert.equal(r.statusCode, 202);
    assert.deepEqual(await t.ownedOrgs('asha@x.io'), [], 'nothing created before the email is confirmed');
    assert.equal((await t.user('asha@x.io')).name, 'Asha Verma', 'whitespace tidied');

    const token = await t.verifyLink('asha@x.io');
    assert.equal((await t.post('/auth/verify-email', { token })).statusCode, 200);
    assert.deepEqual(await t.ownedOrgs('asha@x.io'), [{ name: 'Kettle & Leaf', role: 'owner' }]);
    assert.equal((await t.user('asha@x.io')).signup_org_name, null, 'cleared once used');

    // a second confirmation link (resent) never makes a second org
    await t.post('/auth/resend-verification', { email: 'asha@x.io' });
    const again = await t.verifyLink('asha@x.io');
    await t.post('/auth/verify-email', { token: again });
    assert.equal((await t.ownedOrgs('asha@x.io')).length, 1);

    const s = await t.login('asha@x.io');
    assert.equal(s.me.user.name, 'Asha Verma', 'login returns the name');
    assert.equal((await t.get('/auth/me', { cookie: s.cookie })).json().user.name, 'Asha Verma');
  } finally { await t.app.close(); }
});

test('sign-up: an invited email joins the team instead of getting its own org', needsPg, async () => {
  const t = await setup();
  try {
    await t.post('/auth/signup', { email: 'owner@x.io', password: PW });
    await t.post('/auth/verify-email', { token: await t.verifyLink('owner@x.io') });
    const o = await t.login('owner@x.io');
    const h = { cookie: o.cookie, 'x-csrf-token': o.csrf };
    const org = (await t.post('/orgs', { name: 'Acme' }, h)).json();
    assert.equal((await t.post(`/orgs/${org.id}/invites`, { email: 'new@x.io', role: 'member' }, h)).statusCode, 201);

    assert.equal((await t.post('/auth/signup', { email: 'new@x.io', password: PW, passwordConfirm: PW, name: 'New Person', orgName: 'Side Project' })).statusCode, 202);
    await t.post('/auth/verify-email', { token: await t.verifyLink('new@x.io') });
    assert.deepEqual(await t.ownedOrgs('new@x.io'), [], 'no extra organisation for an invited person');
    assert.equal((await t.user('new@x.io')).signup_org_name, null);
  } finally { await t.app.close(); }
});

test('sign-up: mismatched passwords and bad names are refused, and nothing is stored', needsPg, async () => {
  const t = await setup();
  try {
    const bad = async (extra: any, error: string) => {
      const r = await t.post('/auth/signup', { email: 'x@x.io', password: PW, ...extra });
      assert.equal(r.statusCode, 400, JSON.stringify(extra)); assert.equal(r.json().error, error);
    };
    await bad({ passwordConfirm: PW + 'x' }, 'password_mismatch');
    await bad({ name: '   ' }, 'invalid_name');
    await bad({ name: 'x'.repeat(101) }, 'invalid_name');
    await bad({ name: 'Asha‮evil' }, 'invalid_name');
    await bad({ orgName: '' }, 'invalid_org_name');
    await bad({ orgName: 'Acme\u0000' }, 'invalid_org_name');
    assert.equal(await t.user('x@x.io'), undefined, 'no account created');
  } finally { await t.app.close(); }
});

test('sign-up: an existing email answers the same and changes nothing; old-style sign-up still works', needsPg, async () => {
  const t = await setup();
  try {
    await t.post('/auth/signup', { email: 'zoe@x.io', password: PW, name: 'Zoe', orgName: 'Zoe Co' });
    await t.post('/auth/verify-email', { token: await t.verifyLink('zoe@x.io') });
    const r = await t.post('/auth/signup', { email: 'zoe@x.io', password: PW, passwordConfirm: PW, name: 'Mallory', orgName: 'Takeover' });
    assert.equal(r.statusCode, 202, 'same answer as a new email');
    assert.equal((await t.user('zoe@x.io')).name, 'Zoe');
    assert.deepEqual((await t.ownedOrgs('zoe@x.io')).map(o => o.name), ['Zoe Co']);

    assert.equal((await t.post('/auth/signup', { email: 'api@x.io', password: PW })).statusCode, 202);
    await t.post('/auth/verify-email', { token: await t.verifyLink('api@x.io') });
    assert.deepEqual(await t.ownedOrgs('api@x.io'), [], 'no organisation when none was named');
    assert.equal((await t.login('api@x.io')).me.user.name, null);
  } finally { await t.app.close(); }
});
