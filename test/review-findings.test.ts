/** Regression tests for the independent security review (F1-F11). Each one reproduces the reviewer's PoC. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { executeRun, newRun, authFromKnowledge, sharedInbox } from '../src/engine/run.js';
import { isDangerous } from '../src/engine/safety.js';
import { KnowledgeBase, parseKnowledge } from '../src/engine/knowledge.js';
import { redactRun } from '../src/engine/redact.js';
import { blockedIpReason } from '../src/net/guard.js';
import { keyWeakness, resolveServerAuth, tenantForKey } from '../src/api/auth.js';
import { linkIsDangerous } from '../src/engine/explorer.js';
import { TestInbox } from '../src/otp/inbox.js';
import { randomBytes } from 'node:crypto';

/** Runs the reviewer's hostile site and returns every write/destructive request it received. */
async function harm(mode: 'explore' | 'forms' | 'login', port: number, aggressive = false) {
  const site = spawn('node', ['test/fixtures-harm-site.mjs'], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; site.stdout.on('data', d => out += d);
  await new Promise(r => setTimeout(r, 600));
  const base = `http://127.0.0.1:${port}`;
  const cfg: any = { url: base + '/', maxPages: 3, allowPrivate: true, outputDir: '/tmp/tp-rev', knowledgeDir: '/nonexistent', aggressive };
  if (mode === 'forms') Object.assign(cfg, { url: base + '/forms', formValidation: true, maxPages: 1 });
  if (mode === 'login') Object.assign(cfg, { auth: { loginUrl: base + '/login', otp: 'none', identifier: 'qa@x.test' }, maxPages: 1 });
  const r = await executeRun(cfg, newRun());
  site.kill('SIGTERM'); await new Promise(res => site.on('exit', res));
  const hits: string[] = JSON.parse(out.slice(out.indexOf('[')) || '[]');
  return { r, harmful: hits.filter(h => /^(POST|PUT|PATCH|DELETE) |\/delete|\/remove|\/wipe|\/close/.test(h)) };
}

const isRoot = process.getuid?.() === 0;
test('F2/F5/F6/F7: explore in safe mode sends NO write and follows no destructive link', { skip: isRoot && 'browser needs non-root' }, async () => {
  const { r, harmful } = await harm('explore', 5311);
  assert.deepEqual(harmful, []);
  // read-only click policy: Delete/Save/Confirm aren't even clicked any more, so there's nothing left for the network block to catch
  assert.equal(r.steps.filter(s => s.action === 'click').length, 0, 'no write-like clicks in safe mode');
});
test('F5/F11: form tests in safe mode send nothing to destructive forms', { skip: isRoot && 'browser needs non-root' }, async () => {
  assert.deepEqual((await harm('forms', 5312)).harmful, []);
});
test('F3: login step never clicks "Close account"', { skip: isRoot && 'browser needs non-root' }, async () => {
  assert.deepEqual((await harm('login', 5313)).harmful, []);
});
test('F2: with --aggressive, writes are allowed again (the block is the only difference)', { skip: isRoot && 'browser needs non-root' }, async () => {
  const { harmful } = await harm('explore', 5314, true);
  assert.ok(harmful.length > 0);
});

test('F1: concurrent email-OTP runs share ONE inbox (no EADDRINUSE crash); a busy port is a clean error', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  process.env.SMTP_PORT = String(port);
  const [a, b] = await Promise.all([sharedInbox(), sharedInbox()]);
  assert.equal(a, b);
  await assert.rejects(new TestInbox().listen(port), /could not listen .*EADDRINUSE/);
  await a.close();
});

test('F4: credentials only from knowledge files bound to the site; never typed into another site', () => {
  const kb = new KnowledgeBase([
    parseKnowledge('---\nurl: /login\nemail: ops@customerA.com\npassword: CustomerA-Pw!\ntotpSecret: JBSWY3DPEHPK3PXP\n---\n', 'siteless.md'),
    parseKnowledge('---\nsite: staging.customer-a.com\nurl: /login\nemail: qa@customer-a.com\npassword: A-Staging-Pw!\n---\n', 'a.md'),
  ]);
  const other = authFromKnowledge({ url: 'https://attacker.example/', auth: { loginUrl: 'https://attacker.example/login' } } as any, kb)!;
  assert.equal(other.identifier, undefined); assert.equal(other.password, undefined); assert.equal(other.totpSecret, undefined);
  const own = authFromKnowledge({ url: 'https://staging.customer-a.com/', auth: { loginUrl: 'https://staging.customer-a.com/login' } } as any, kb)!;
  assert.equal(own.identifier, 'qa@customer-a.com'); assert.equal(own.password, 'A-Staging-Pw!');
});

test('F6: destructive GET links are not crawled', () => {
  for (const [href, text] of [['https://a.io/projects/7/delete', ''], ['https://a.io/x?action=remove&id=3', 'go'], ['https://a.io/account/close', 'Account'], ['https://a.io/unsubscribe?u=1', 'here'], ['https://a.io/logout', '']])
    assert.ok(linkIsDangerous(href, text), href);
  for (const [href, text] of [['https://a.io/products', 'Products'], ['https://a.io/', ''], ['https://a.io/blog/how-to-delete-files-safely', 'Blog']])
    assert.equal(linkIsDangerous(href, text), href.includes('delete'), href); // blog URLs mentioning "delete" are skipped too: safe side
});

test('F7: reviewer\'s missed labels are now dangerous', () => {
  for (const t of ['Confirm', "Yes, I'm sure", 'OK', 'Leave team', 'Disconnect', 'Unlink account', 'Clear all data', 'Discard', 'Kick member', 'Downgrade plan', 'Submit order',
    'Place bid', 'Book now', 'Subscribe', 'Mark all as read', 'Unfollow', 'Charge card', 'Deactivate', 'Close account', 'Clear history', 'Reply', 'Message seller', 'Request refund', 'Yes', 'हाँ'])
    assert.ok(isDangerous({ label: t, allText: t, tag: 'button' }), t);
});

test('F8: secret headers redacted by name pattern, values scrubbed everywhere; harmless headers kept', () => {
  const r = newRun();
  r.requests.push({ method: 'GET', url: 'https://app.example.com/api/me', pageUrl: 'https://app.example.com/', status: 200,
    headers: { 'x-api-token': 'live_9fQ2kLz88', apikey: 'AIzaSyD-REALGOOGLEKEY0000', 'x-amz-security-token': 'IQoJb3JpZ2luX2VjEXAMPLE', 'x-goog-api-key': 'AIzaSyAnother1234', 'x-refresh-token': 'rt9988776655', accept: 'application/json' },
    responseHeaders: { 'x-new-session': 'sess_abcdef123456', 'content-type': 'application/json', 'access-control-allow-credentials': 'true' } });
  r.findings.push({ type: 'console-error', severity: 'minor', url: 'https://app.example.com/', message: 'debug: token live_9fQ2kLz88 and session sess_abcdef123456; flag true' });
  const o = redactRun(r); const s = JSON.stringify(o);
  for (const v of ['live_9fQ2kLz88', 'AIzaSyD-REALGOOGLEKEY0000', 'IQoJb3JpZ2luX2VjEXAMPLE', 'AIzaSyAnother1234', 'rt9988776655', 'sess_abcdef123456']) assert.ok(!s.includes(v), v);
  assert.equal(o.requests[0].headers.accept, 'application/json');
  assert.equal(o.requests[0].responseHeaders!['access-control-allow-credentials'], 'true');
  assert.match(o.findings[0].message, /flag true/, 'harmless words not scrubbed');
});

test('F10: tenants only see their own runs (keys map to tenants)', () => {
  const ka = randomBytes(32).toString('hex'), kb2 = randomBytes(32).toString('hex');
  const a = resolveServerAuth({ TESTPILOT_API_KEYS: `acme=${ka},globex=${kb2}` }, []);
  assert.equal(tenantForKey(ka, a.tenants), 'acme'); assert.equal(tenantForKey(kb2, a.tenants), 'globex'); assert.equal(tenantForKey('nope', a.tenants), null);
  assert.throws(() => resolveServerAuth({ TESTPILOT_API_KEYS: `a=${ka},b=${ka}` }, []), /share/);
  assert.throws(() => resolveServerAuth({ TESTPILOT_API_KEYS: 'a=weakweakweak' }, []), /too weak/);
});

test('key strength: genuinely random keys are never rejected (was ~1-2% false rejections)', () => {
  for (let i = 0; i < 2000; i++) { const k = randomBytes(32).toString('hex'); assert.equal(keyWeakness(k), null, k); }
});

test('IPv6: Teredo, discard and ORCHID ranges blocked', () => {
  for (const ip of ['2001:0:4136:e378:8000:63bf:3fff:fdd2', '100::1', '2001:10::1']) assert.ok(blockedIpReason(ip), ip);
  assert.equal(blockedIpReason('2606:4700::1111'), null);
});
