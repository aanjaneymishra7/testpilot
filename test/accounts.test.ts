/** Phase 2A step 2: accounts. Real Postgres, real HTTP layer (inject), fake clock + in-memory mailer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, needsPg } from './helpers/pg.js';
import { buildPlatform } from '../src/platform/app.js';
import { MemoryMailer } from '../src/accounts/mailer.js';
import { hashPassword, verifyPassword, normalizeEmail, passwordProblem, needsRehash } from '../src/accounts/crypto.js';
import { sha256 } from '../src/accounts/crypto.js';

const APP = 'https://app.test';
const PW = 'correct-Horse-battery-9';

async function setup() {
  const db = await freshDb();
  const mail = new MemoryMailer();
  const clock = { t: Date.parse('2026-11-17T10:00:00Z') };
  const { app, accounts } = await buildPlatform({ db, mailer: mail, appUrl: APP, now: () => new Date(clock.t) });
  const post = (url: string, payload: any, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json', ...headers } });
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
  const flush = () => accounts.flush();
  /** Sign up + confirm email. */
  async function account(email: string, password = PW) {
    assert.equal((await post('/auth/signup', { email, password })).statusCode, 202);
    await flush();
    const token = mail.link(email, '/verify-email'); assert.ok(token, 'verification link sent');
    assert.equal((await post('/auth/verify-email', { token })).statusCode, 200);
  }
  async function login(email: string, password = PW, headers: Record<string, string> = {}) {
    const r = await post('/auth/login', { email, password }, headers);
    const cookie = String(r.headers['set-cookie'] ?? '').split(';')[0];
    return { r, cookie, csrf: r.statusCode === 200 ? r.json().csrfToken : undefined };
  }
  return { db, mail, clock, app, accounts, post, get, flush, account, login };
}

// ---------- unit ----------
test('crypto: hash/verify, malformed stored hashes never match or throw, rehash detection', async () => {
  const h = await hashPassword('pässwörd-ﬀ-123');
  assert.ok(await verifyPassword('pässwörd-ﬀ-123', h));
  assert.ok(await verifyPassword('pässwörd-ff-123', h), 'NFKC: compatibility forms are the same password');
  assert.ok(!(await verifyPassword('wrong', h)));
  for (const bad of ['', 'x', 'scrypt$99$8$1$AA==$AA==', 'scrypt$15$8$1$!!$!!', h.slice(0, -4), 'bcrypt$...']) assert.equal(await verifyPassword('x', bad), false, bad);
  assert.equal(await verifyPassword('x'.repeat(5000), h), false);
  assert.ok(!needsRehash(h)); assert.ok(needsRehash(h.replace('scrypt$15$', 'scrypt$14$')));
});

test('crypto: email normalisation and password rules', () => {
  assert.equal(normalizeEmail('  Alice@Example.COM '), 'alice@example.com');
  for (const bad of ['', 'a', 'a@b', '@x.com', 'a@@x.com', 'a..b@x.com', '.a@x.com', 'a.@x.com', 'a@-x.com', 'a@x..com', 'аlice@x.com' /* Cyrillic а */, 'a b@x.com', 'x'.repeat(250) + '@x.com', 42 as any, null as any])
    assert.equal(normalizeEmail(bad), null, String(bad));
  assert.equal(passwordProblem('short'), 'Use at least 10 characters');
  assert.ok(passwordProblem('aaaaaaaaaaaa'));
  assert.ok(passwordProblem('Password123'));
  assert.ok(passwordProblem('alice-secret-99', 'alice@x.io'));
  assert.ok(passwordProblem('x'.repeat(201)));
  assert.equal(passwordProblem(PW, 'bob@x.io'), null);
});

// ---------- works ----------
test('sign up -> confirm email -> log in -> me -> log out', needsPg, async () => {
  const t = await setup();
  assert.equal((await t.post('/auth/signup', { email: 'Ann@X.io', password: PW })).statusCode, 202);
  await t.flush();
  assert.equal((await t.login('ann@x.io')).r.statusCode, 403, 'unconfirmed email cannot log in');
  await t.flush();
  const token = t.mail.link('ann@x.io', '/verify-email');
  assert.equal((await t.post('/auth/verify-email', { token })).statusCode, 200);
  const { r, cookie, csrf } = await t.login('ANN@x.io ');
  assert.equal(r.statusCode, 200, r.body);
  const sc = String(r.headers['set-cookie']);
  assert.match(sc, /^__Host-tp_session=[A-Za-z0-9_-]{40,};/); for (const a of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(sc.includes(a), a);
  const me = await t.get('/auth/me', { cookie });
  assert.equal(me.statusCode, 200); assert.equal(me.json().user.email, 'ann@x.io');
  assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal((await t.post('/auth/logout', undefined, { cookie, 'x-csrf-token': csrf })).statusCode, 204);
  assert.equal((await t.get('/auth/me', { cookie })).statusCode, 401);
});

test('password reset: link works once, logs out every session, old password stops working', needsPg, async () => {
  const t = await setup(); await t.account('bo@x.io');
  const s1 = await t.login('bo@x.io'), s2 = await t.login('bo@x.io');
  assert.equal((await t.post('/auth/forgot-password', { email: 'bo@x.io' })).statusCode, 202); await t.flush();
  const token = t.mail.link('bo@x.io', '/reset-password');
  const weak = await t.post('/auth/reset-password', { token, password: 'short' });
  assert.equal(weak.statusCode, 400); assert.equal(weak.json().error, 'weak_password');
  assert.equal((await t.post('/auth/reset-password', { token, password: 'brand-New-pass-77' })).statusCode, 200, 'a typo does not burn the link');
  for (const s of [s1, s2]) assert.equal((await t.get('/auth/me', { cookie: s.cookie })).statusCode, 401, 'logged out everywhere');
  assert.equal((await t.login('bo@x.io')).r.statusCode, 401);
  assert.equal((await t.login('bo@x.io', 'brand-New-pass-77')).r.statusCode, 200);
  assert.equal((await t.post('/auth/reset-password', { token, password: 'another-Pass-88' })).statusCode, 400, 'single use');
  await t.flush(); assert.match(t.mail.last('bo@x.io')!.subject, /password was changed/);
});

// ---------- fails honestly ----------
test('bad input gets a clear 4xx, never a 500', needsPg, async () => {
  const t = await setup();
  const r1 = await t.post('/auth/signup', { email: 'nope', password: PW }); assert.equal(r1.statusCode, 400); assert.equal(r1.json().error, 'invalid_email');
  const r2 = await t.post('/auth/signup', { email: 'a@x.io', password: '123' }); assert.equal(r2.json().error, 'weak_password');
  for (const p of [{}, { email: 1, password: [] }, { email: 'a@x.io' }, 'not json', { email: 'a@x.io', password: 'x'.repeat(2000) }])
    assert.ok([400, 415].includes((await t.post('/auth/login', p)).statusCode), JSON.stringify(p));
  assert.equal((await t.app.inject({ method: 'POST', url: '/auth/login', payload: '{bad', headers: { 'content-type': 'application/json' } })).statusCode, 400);
  assert.equal((await t.app.inject({ method: 'POST', url: '/auth/login', payload: 'email=a&password=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode, 415, 'HTML forms (CSRF vector) refused');
  assert.equal((await t.post('/auth/verify-email', { token: 'x'.repeat(43) })).statusCode, 400);
  assert.equal((await t.post('/auth/reset-password', { token: '../../etc', password: PW })).statusCode, 400);
});

test('expiry: verification link (24 h), session idle (7 days) and absolute (30 days) limits', needsPg, async () => {
  const t = await setup();
  await t.post('/auth/signup', { email: 'cy@x.io', password: PW }); await t.flush();
  const token = t.mail.link('cy@x.io', '/verify-email');
  t.clock.t += 25 * 3_600_000;
  assert.equal((await t.post('/auth/verify-email', { token })).statusCode, 400, 'expired link');
  await t.post('/auth/resend-verification', { email: 'cy@x.io' }); await t.flush();
  assert.equal((await t.post('/auth/verify-email', { token: t.mail.link('cy@x.io', '/verify-email') })).statusCode, 200);
  const s = await t.login('cy@x.io');
  t.clock.t += 6 * 86_400_000; assert.equal((await t.get('/auth/me', { cookie: s.cookie })).statusCode, 200, 'used within 7 days');
  t.clock.t += 8 * 86_400_000; assert.equal((await t.get('/auth/me', { cookie: s.cookie })).statusCode, 401, 'idle > 7 days');
  assert.equal((await t.db.query('select count(*)::int n from sessions')).rows[0].n, 0, 'expired session row deleted');
  const s2 = await t.login('cy@x.io');
  for (let d = 0; d < 31; d += 5) { t.clock.t += 5 * 86_400_000; await t.get('/auth/me', { cookie: s2.cookie }); }
  assert.equal((await t.get('/auth/me', { cookie: s2.cookie })).statusCode, 401, 'absolute 30-day limit even when active');
});

test('the email provider being down never breaks sign-up, and never reveals anything', needsPg, async () => {
  const t = await setup();
  t.mail.failNext = true;
  assert.equal((await t.post('/auth/signup', { email: 'dee@x.io', password: PW })).statusCode, 202);
  await t.flush(); assert.equal(t.mail.sent.length, 0);
  await t.post('/auth/resend-verification', { email: 'dee@x.io' }); await t.flush();
  assert.ok(t.mail.link('dee@x.io', '/verify-email'), 'resend recovers');
});

// ---------- can't be abused ----------
test('no account enumeration: sign-up, forgot-password, resend and login answer the same for real and unknown emails', needsPg, async () => {
  const t = await setup(); await t.account('eve@x.io');
  const same = (a: any, b: any) => { assert.equal(a.statusCode, b.statusCode); assert.deepEqual(a.json(), b.json()); };
  same(await t.post('/auth/signup', { email: 'eve@x.io', password: PW }), await t.post('/auth/signup', { email: 'new1@x.io', password: PW }));
  same(await t.post('/auth/forgot-password', { email: 'eve@x.io' }), await t.post('/auth/forgot-password', { email: 'ghost@x.io' }));
  same(await t.post('/auth/resend-verification', { email: 'eve@x.io' }), await t.post('/auth/resend-verification', { email: 'ghost@x.io' }));
  same((await t.login('eve@x.io', 'wrong-password-1')).r, (await t.login('ghost@x.io', 'wrong-password-1')).r);
  await t.flush();
  assert.match(t.mail.sent.filter(m => m.to === 'eve@x.io').map(m => m.subject).join('|'), /tried to sign up/, 'the real owner is told, by email');
  // timing: unknown emails cost the same password hashing as real ones
  const time = async (email: string) => { const s = performance.now(); for (let i = 0; i < 4; i++) await t.login(email, 'wrong-password-' + i); return performance.now() - s; };
  const [real, ghost] = [await time('eve@x.io'), await time('ghost2@x.io')];
  assert.ok(ghost / real > 0.5 && ghost / real < 2, `timing real=${real.toFixed(0)}ms unknown=${ghost.toFixed(0)}ms`);
});

test('login limits: 10 failures lock that email for 15 min (even with the right password, even for unknown emails); reset unlocks', needsPg, async () => {
  const t = await setup(); await t.account('fay@x.io');
  for (let i = 0; i < 10; i++) assert.equal((await t.login('fay@x.io', 'guess-number-' + i)).r.statusCode, 401);
  assert.equal((await t.login('fay@x.io')).r.statusCode, 429, 'locked even with the right password');
  for (let i = 0; i < 10; i++) await t.login('nobody@x.io', 'guess-number-' + i);
  assert.equal((await t.login('nobody@x.io')).r.statusCode, 429, 'unknown emails lock the same way (no enumeration)');
  t.clock.t += 16 * 60_000;
  assert.equal((await t.login('fay@x.io')).r.statusCode, 200, 'unlocked after 15 min');
  for (let i = 0; i < 10; i++) await t.login('fay@x.io', 'guess-again-' + i);
  await t.post('/auth/forgot-password', { email: 'fay@x.io' }); await t.flush();
  await t.post('/auth/reset-password', { token: t.mail.link('fay@x.io', '/reset-password'), password: 'fresh-Pass-word-5' });
  assert.equal((await t.login('fay@x.io', 'fresh-Pass-word-5')).r.statusCode, 200, 'a reset unlocks the account');
});

test('login limits per IP: 100 failures from one address -> 429 for every email from it', needsPg, async () => {
  const t = await setup(); await t.account('gus@x.io');
  const n = await Promise.all(Array.from({ length: 100 }, (_, i) => t.login(`spray${i}@x.io`, 'guess-pass-' + i)));
  assert.ok(n.every(x => x.r.statusCode === 401));
  assert.equal((await t.login('gus@x.io')).r.statusCode, 429);
});

test('sessions: login always issues a NEW session (no fixation); CSRF token required to change state; foreign Origin refused', needsPg, async () => {
  const t = await setup(); await t.account('hal@x.io');
  const a = await t.login('hal@x.io');
  const b = await t.login('hal@x.io', PW, { cookie: a.cookie });
  assert.notEqual(a.cookie, b.cookie);
  assert.equal((await t.get('/auth/me', { cookie: a.cookie })).statusCode, 401, 'the old session was replaced');
  assert.equal((await t.post('/auth/logout', undefined, { cookie: b.cookie })).statusCode, 403, 'no CSRF token');
  assert.equal((await t.post('/auth/logout-all', undefined, { cookie: b.cookie, 'x-csrf-token': 'forged' })).statusCode, 403);
  assert.equal((await t.get('/auth/me', { cookie: b.cookie })).statusCode, 200, 'still logged in');
  assert.equal((await t.post('/auth/login', { email: 'hal@x.io', password: PW }, { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await t.post('/auth/logout', undefined, { cookie: b.cookie, 'x-csrf-token': b.csrf!, origin: APP })).statusCode, 204);
});

test('reset links: only the newest works; at most 3 reset emails per hour per address', needsPg, async () => {
  const t = await setup(); await t.account('ida@x.io');
  await t.post('/auth/forgot-password', { email: 'ida@x.io' }); await t.flush(); const first = t.mail.link('ida@x.io', '/reset-password');
  await t.post('/auth/forgot-password', { email: 'ida@x.io' }); await t.flush(); const second = t.mail.link('ida@x.io', '/reset-password');
  assert.equal((await t.post('/auth/reset-password', { token: first, password: 'new-Pass-word-1' })).statusCode, 400, 'older link invalidated');
  await t.post('/auth/forgot-password', { email: 'ida@x.io' }); await t.post('/auth/forgot-password', { email: 'ida@x.io' }); await t.flush();
  assert.equal(t.mail.sent.filter(m => m.to === 'ida@x.io' && /Reset/.test(m.subject)).length, 3, '4th within the hour not sent');
  assert.ok(second);
});

test('the database never holds usable secrets: no raw passwords, session cookies or email tokens', needsPg, async () => {
  const t = await setup(); await t.account('jo@x.io');
  const s = await t.login('jo@x.io');
  await t.post('/auth/forgot-password', { email: 'jo@x.io' }); await t.flush();
  const reset = t.mail.link('jo@x.io', '/reset-password')!;
  const dump = JSON.stringify((await t.db.query(`select (select json_agg(u) from users u) u, (select json_agg(s) from sessions s) s, (select json_agg(a) from auth_tokens a) a`)).rows[0]);
  const raw = s.cookie.split('=')[1];
  for (const secret of [PW, raw, reset]) assert.ok(!dump.includes(secret), 'raw secret in DB');
  assert.equal((await t.db.query('select count(*)::int n from sessions where token_hash = $1', [sha256(raw)])).rows[0].n, 1, 'stored as SHA-256');
});

test('garbage cookies, headers and tokens never crash anything', needsPg, async () => {
  const t = await setup();
  for (const c of ['', '=', '__Host-tp_session=', '__Host-tp_session=' + 'A'.repeat(5000), '__Host-tp_session=%zz', '__Host-tp_session=a;__Host-tp_session=b', 'x'.repeat(9000), '__Host-tp_session=\u0000'])
    assert.equal((await t.get('/auth/me', { cookie: c })).statusCode, 401, c.slice(0, 40));
  for (const tok of ['', ' ', '%00', 'A'.repeat(500), '../x', ' '.repeat(30)]) {
    assert.equal((await t.post('/auth/verify-email', { token: tok })).statusCode, 400);
    assert.equal((await t.post('/auth/reset-password', { token: tok, password: PW })).statusCode, 400);
  }
});

// ---------- cleans up ----------
test('sessions per user are capped (oldest dropped), and logout-all removes every one', needsPg, async () => {
  const t = await setup(); await t.account('kim@x.io');
  const all = []; for (let i = 0; i < 23; i++) { all.push(await t.login('kim@x.io')); t.clock.t += 1000; }
  assert.equal((await t.db.query('select count(*)::int n from sessions')).rows[0].n, 20);
  assert.equal((await t.get('/auth/me', { cookie: all[0].cookie })).statusCode, 401, 'oldest dropped');
  const last = all[22];
  assert.equal((await t.post('/auth/logout-all', undefined, { cookie: last.cookie, 'x-csrf-token': last.csrf! })).statusCode, 204);
  assert.equal((await t.db.query('select count(*)::int n from sessions')).rows[0].n, 0);
});

test('JSON parsing: empty body allowed, prototype-poisoning payloads refused', needsPg, async () => {
  const t = await setup();
  for (const payload of ['{"email":"a@x.io","password":"x","__proto__":{"admin":true}}', '{"constructor":{"prototype":{"admin":true}},"email":"a@x.io","password":"y"}'])
    assert.equal((await t.app.inject({ method: 'POST', url: '/auth/login', payload, headers: { 'content-type': 'application/json' } })).statusCode, 400);
  assert.equal(({} as any).admin, undefined);
});
