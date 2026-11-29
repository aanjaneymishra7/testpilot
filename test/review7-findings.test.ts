/** Round 7 (Phase 2A review): atomic rate limits, hashing off the shared thread pool, remembered browsers, email abuse, domain re-check. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { needsPg } from './helpers/pg.js';
import { platform, PW, type As } from './helpers/platform.js';
import { Worker } from '../src/runs/worker.js';
import { readConfig } from '../src/platform/main.js';

type P = Awaited<ReturnType<typeof platform>>;
const login = (t: P, email: string, password: string, ip = '203.0.113.1', cookie?: string) =>
  t.app.inject({ method: 'POST', url: '/auth/login', remoteAddress: ip, payload: { email, password }, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) } });
const counts = (rs: Array<{ statusCode: number }>) => rs.reduce((m, r) => (m[r.statusCode] = (m[r.statusCode] ?? 0) + 1, m), {} as Record<number, number>);
const deviceCookie = (r: any) => String([r.headers['set-cookie']].flat().find((c: string) => /tp_device=/.test(c)) ?? '').split(';')[0];

// ---------- #1 bursts can't slip past limits ----------
test('#1 a burst of 200 simultaneous guesses: at most 10 are checked, the rest 429 (even the right password)', needsPg, async () => {
  const t = await platform(); await t.user('ann@x.io');
  const rs = await Promise.all(Array.from({ length: 200 }, (_, i) => login(t, 'ann@x.io', i === 150 ? PW : 'guess-pass-' + i)));
  const c = counts(rs);
  assert.ok((c[401] ?? 0) + (c[200] ?? 0) <= 10, JSON.stringify(c)); assert.ok((c[429] ?? 0) >= 190, JSON.stringify(c));
  assert.equal(rs[150].statusCode === 200 && (c[401] ?? 0) >= 10, false, 'the right password was not reachable beyond the limit');
});

test('#1 bursts: 120 sign-ups from one IP -> at most 20 accounts; 30 reset requests -> at most 3 emails and ONE live link', needsPg, async () => {
  const t = await platform(); await t.user('vic@x.io');
  await Promise.all(Array.from({ length: 120 }, (_, i) => t.app.inject({ method: 'POST', url: '/auth/signup', remoteAddress: '198.51.100.7', payload: { email: `bulk${i}@x.io`, password: PW }, headers: { 'content-type': 'application/json' } })));
  assert.ok((await t.db.query(`select count(*)::int n from users where email like 'bulk%'`)).rows[0].n <= 20);
  await Promise.all(Array.from({ length: 30 }, () => t.post('/auth/forgot-password', { email: 'vic@x.io' }))); await t.flush();
  assert.ok(t.mail.sent.filter(m => m.to === 'vic@x.io' && /Reset/.test(m.subject)).length <= 3);
  assert.equal((await t.db.query(`select count(*)::int n from auth_tokens where purpose = 'reset_password' and used_at is null`)).rows[0].n, 1);
});

test('#1 bursts: 50 simultaneous domain checks -> at most 10 DNS lookups; 100 bad API keys -> at most 30 evaluated', needsPg, async () => {
  let lookups = 0;
  const t = await platform({ domainDeps: { resolveTxt: async () => { lookups++; throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); }, fileUrl: () => 'http://127.0.0.1:1/' } } as any);
  const u = await t.user('dom@x.io'); const org = (await t.as(u).post('/orgs', { name: 'D' })).json().id;
  const d = (await t.as(u).post(`/orgs/${org}/domains`, { host: 'burst.io' })).json();
  await Promise.all(Array.from({ length: 50 }, () => t.as(u).post(`/orgs/${org}/domains/${d.id}/verify`)));
  assert.ok(lookups <= 10, `lookups=${lookups}`);
  const rs = await Promise.all(Array.from({ length: 100 }, (_, i) => t.app.inject({ method: 'GET', url: '/v1/whoami', headers: { authorization: 'Bearer tp_live_' + String(i).padStart(49, 'A') } })));
  assert.ok((counts(rs)[401] ?? 0) <= 30, JSON.stringify(counts(rs)));
});

// ---------- #2 login floods don't freeze the server ----------
test('#2 a 400-login flood no longer stalls file reads / DNS lookups; overload gets a fast 503, never a crash', needsPg, async () => {
  const t = await platform(); await t.user('flood@x.io');
  const probe = async () => { const s = performance.now(); await readFile('/etc/hostname'); await lookup('localhost'); return performance.now() - s; };
  const flood = Promise.all(Array.from({ length: 400 }, (_, i) => login(t, `x${i}@nobody.io`, 'whatever-pass-1', `203.0.113.${i % 250}`)));
  await new Promise(r => setTimeout(r, 200));
  const during = await probe();
  const rs = await flood;
  assert.ok(during < 1000, `file read + DNS took ${during.toFixed(0)} ms during the flood (was 11 s before the fix)`);
  const c = counts(rs); assert.ok(!c[500], JSON.stringify(c)); assert.ok((c[503] ?? 0) > 0, 'excess load is shed with 503');
  assert.equal((await login(t, 'flood@x.io', PW, '192.0.2.50')).statusCode, 200, 'service fine afterwards');
});

// ---------- #4 shared IPs / targeted lockouts don't block real users ----------
test('#4 a remembered browser still logs in while its IP and email are being hammered; attackers without it stay blocked', needsPg, async () => {
  const t = await platform(); await t.user('ida@x.io');
  const first = await login(t, 'ida@x.io', PW, '10.9.9.9'); assert.equal(first.statusCode, 200);
  const dev = deviceCookie(first); assert.match(dev, /^__Host-tp_device=/);
  assert.match(String([first.headers['set-cookie']].flat().find((c: string) => /tp_device=/.test(c))), /HttpOnly; SameSite=Strict; Max-Age=\d+; Secure/);
  for (let i = 0; i < 100; i++) await login(t, `spray${i}@x.io`, 'nope-nope-' + i, '10.9.9.9');      // office IP exhausted by someone else
  for (let i = 0; i < 10; i++) await login(t, 'ida@x.io', 'nope-nope-' + i, '198.51.100.66');       // attacker locks ida's email
  assert.equal((await login(t, 'ida@x.io', PW, '10.9.9.9')).statusCode, 429, 'without the cookie: blocked');
  assert.equal((await login(t, 'ida@x.io', PW, '10.9.9.9', dev)).statusCode, 200, 'with her remembered browser: in');
  assert.equal((await login(t, 'eve@x.io', 'x-pass-12345', '10.9.9.9', dev)).statusCode, 429, 'the cookie only helps its own account');
  for (let i = 0; i < 10; i++) await login(t, 'ida@x.io', 'wrong-again-' + i, '10.9.9.9', dev);
  assert.equal((await login(t, 'ida@x.io', PW, '10.9.9.9', dev)).statusCode, 429, 'a stolen cookie still gets only 10 guesses');
  await t.post('/auth/forgot-password', { email: 'ida@x.io' }); await t.flush();
  await t.post('/auth/reset-password', { token: t.mail.link('ida@x.io', '/reset-password'), password: 'brand-New-pass-77' });
  assert.equal((await t.db.query(`select count(*)::int n from device_tokens`)).rows[0].n, 0, 'a reset forgets remembered browsers');
});

test('#4 production start warns when TP_TRUST_PROXY is not set', () => {
  const env = { DATABASE_URL: 'postgres://x', APP_URL: 'https://app.example.com', TP_SECRET_KEY: 'a'.repeat(64), SMTP_URL: 'smtps://u:p@smtp.example.com', MAIL_FROM: 'hello@example.com' };
  assert.match(readConfig(env).warnings.join(' '), /TP_TRUST_PROXY is not set/);
  assert.deepEqual(readConfig({ ...env, TP_TRUST_PROXY: '1' }).warnings, []);
});

// ---------- #3 our email can't be used for abuse ----------
test('#3 "someone tried to sign up" notice at most once a day per address; invites carry no customer text and are capped', needsPg, async () => {
  const t = await platform(); await t.user('vic@x.io');
  for (let i = 0; i < 30; i++) await t.app.inject({ method: 'POST', url: '/auth/signup', remoteAddress: `198.51.100.${i}`, payload: { email: 'vic@x.io', password: PW }, headers: { 'content-type': 'application/json' } });
  await t.flush();
  assert.equal(t.mail.sent.filter(m => m.to === 'vic@x.io' && /tried to sign up/.test(m.subject)).length, 1);
  const a = await t.user('att@evil.io');
  const org = (await t.as(a).post('/orgs', { name: 'URGENT verify at https://evil.example/login' })).json().id;
  const codes: number[] = [];
  for (let i = 0; i < 25; i++) codes.push((await t.as(a).post(`/orgs/${org}/invites`, { email: `p${i}@anywhere.io` })).statusCode);
  assert.equal(codes.filter(c => c === 201).length, 20, 'at most 20 invites per sender per day'); await t.flush();
  const m = t.mail.last('p0@anywhere.io')!;
  assert.doesNotMatch(m.subject + m.text, /URGENT|evil\.example/, 'the org name never appears in our email');
  const b = await t.user('b2@x.io'); const ob = (await t.as(b).post('/orgs', { name: 'B' })).json().id;
  const rc = []; for (let i = 0; i < 4; i++) rc.push((await t.as(b).post(`/orgs/${ob}/invites`, { email: 'target@x.io' })).statusCode);
  assert.deepEqual(rc, [201, 201, 201, 429], 'at most 3 invites per recipient per day');
});

// ---------- #5 domain re-checked right before an active run ----------
test('#5 an active run whose domain lost verification after submission is refused at start; never runs active tests', needsPg, async () => {
  const txt = new Map<string, string[]>();
  const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const t = await platform({ guard, domainDeps: { guard, resolveTxt: async (n: string) => { const v = txt.get(n); if (!v) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return v.map(x => [x]); } } } as any);
  const u = await t.user('own@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const d = (await t.as(u).post(`/orgs/${org}/domains`, { host: 'staging.acme.io' })).json();
  txt.set('_testpilot-verify.staging.acme.io', [d.instructions.dns.value]); await t.as(u).post(`/orgs/${org}/domains/${d.id}/verify`);
  const keep = (await t.as(u).post(`/orgs/${org}/runs`, { url: 'https://staging.acme.io/', aggressive: true })).json().id;
  const ran: any[] = []; const ex: any = async (cfg: any, r: any) => { ran.push({ id: r.id, aggressive: cfg.aggressive }); return { ...r, status: 'passed', pagesVisited: [], findings: [], requests: [], steps: [], artifacts: [] }; };
  const w = new Worker(t.db, t.secretBox, { executor: ex, outRoot: t.outRoot, approve: (o, url) => t.domains.approvedForActive(o, url) });
  await w.runOnce(); assert.deepEqual(ran, [{ id: keep, aggressive: true }], 'still verified -> runs');
  const lost = (await t.as(u).post(`/orgs/${org}/runs`, { url: 'https://staging.acme.io/', aggressive: true })).json().id;
  await t.as(u).del(`/orgs/${org}/domains/${d.id}`);
  await w.runOnce();
  const row = (await t.db.query('select status, error from runs where id = $1', [lost])).rows[0];
  assert.equal(row.status, 'error'); assert.match(row.error, /no longer verified/); assert.equal(ran.length, 1, 'executor never called');
  const blind = (await t.db.query(`insert into runs (org_id, target_url, config) values ($1, 'https://staging.acme.io/', '{"url":"https://staging.acme.io/","aggressive":true}') returning id`, [org])).rows[0].id;
  await new Worker(t.db, t.secretBox, { executor: ex, outRoot: t.outRoot }).runOnce();
  assert.equal((await t.db.query('select status from runs where id = $1', [blind])).rows[0].status, 'error', 'no checker configured -> fail closed');
});
