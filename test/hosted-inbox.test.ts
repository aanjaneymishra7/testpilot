/** Phase 2A step 7: hosted email OTP inbox. Real Postgres, real SMTP, real engine; container protocol via the real worker entry point. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomInt } from 'node:crypto';
import nodemailer from 'nodemailer';
import { join } from 'node:path';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { createRunInbox, InboxSmtpServer, pruneInbox } from '../src/inbox/hosted.js';
import { Worker } from '../src/runs/worker.js';
import { inProcessExecutor } from '../src/runs/executors.js';
import { runInContainer, defaultContainerOptions } from '../src/runner/docker.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const DOMAIN = 'inbox.testpilot.test';
let port = 2640;
async function setup() {
  const t = await platform();
  const ann = await t.user('ann@x.io'); const org = (await t.as(ann).post('/orgs', { name: 'Acme' })).json().id as string;
  const key = (await t.as(ann).post(`/orgs/${org}/keys`, { name: 'CI' })).json().key as string;
  const smtpPort = port++;
  const smtp = new InboxSmtpServer(t.db, { domain: DOMAIN }); await smtp.listen(smtpPort, '127.0.0.1');
  const send = (to: string, subject: string, text: string, from = 'no-reply@shop.io') =>
    nodemailer.createTransport({ host: '127.0.0.1', port: smtpPort, secure: false, ignoreTLS: true }).sendMail({ from, to, subject, text });
  const runRow = async () => (await t.db.query(`insert into runs (org_id, target_url, config, status) values ($1, 'https://x.io', '{}', 'running') returning id`, [org])).rows[0].id as string;
  return { t, org, key, smtp, smtpPort, send, runRow };
}

// ---------- works ----------
test('a run gets its own address; mail to it is received and the OTP extracted; at the end address and mail are deleted', needsPg, async () => {
  const { t, org, smtp, send, runRow } = await setup();
  try {
    const run = await runRow();
    const { source, done } = await createRunInbox(t.db, { id: run, orgId: org }, { domain: DOMAIN, pollMs: 50 });
    assert.match(source.newAddress(), /^run-[a-z0-9]{20}@inbox\.testpilot\.test$/); assert.equal(source.newAddress(), source.address);
    const since = Date.now() - 1000;
    await send(source.address.toUpperCase(), 'Your login code', 'Use 482913 to sign in. It expires in 10 minutes.');
    assert.equal(await source.waitForOtp(source.address, { since, timeoutMs: 5000 }), '482913');
    await done();
    assert.equal((await t.db.query('select count(*)::int n from inbox_messages')).rows[0].n, 0, 'OTP mail gone with the run');
  } finally { await smtp.close(); }
});

// ---------- fails honestly / can't be abused ----------
test('SMTP accepts mail only for registered, unexpired run addresses (not an open mail sink); size and count limits', needsPg, async () => {
  const { t, org, smtp, send, runRow } = await setup();
  try {
    const run = await runRow();
    const { source } = await createRunInbox(t.db, { id: run, orgId: org }, { domain: DOMAIN });
    for (const to of [`run-${'a'.repeat(20)}@${DOMAIN}`, 'someone@gmail.com', `admin@${DOMAIN}`, `run-${'a'.repeat(20)}@evil.com`])
      await assert.rejects(send(to, 'x', 'y'), /550|No such mailbox|rejected/i, to);
    await assert.rejects(send(source.address, 'big', 'x'.repeat(300 * 1024)), /552|too large|size/i);
    for (let i = 0; i < 55; i++) await send(source.address, `m${i}`, `code ${100000 + i}`);
    assert.equal((await t.db.query('select count(*)::int n from inbox_messages')).rows[0].n, 50, 'capped per address');
    await t.db.query(`update inbox_addresses set expires_at = now() - interval '1 minute'`);
    await assert.rejects(send(source.address, 'late', '111111'), /550/);
    assert.equal(await pruneInbox(t.db), 1);
    assert.equal((await t.db.query('select count(*)::int n from inbox_messages')).rows[0].n, 0);
  } finally { await smtp.close(); }
});

test('ISOLATION: a run can only read its own address; another run\'s codes never reach it', needsPg, async () => {
  const { t, org, smtp, send, runRow } = await setup();
  try {
    const a = await createRunInbox(t.db, { id: await runRow(), orgId: org }, { domain: DOMAIN, pollMs: 50 });
    const b = await createRunInbox(t.db, { id: await runRow(), orgId: org }, { domain: DOMAIN, pollMs: 50 });
    await send(b.source.address, 'code', 'Your code is 777111');
    await assert.rejects(a.source.waitForOtp(b.source.address, { timeoutMs: 1000 }), /only read its own/);
    await assert.rejects(a.source.waitForOtp(a.source.address, { timeoutMs: 1000 }), /No OTP email arrived/);
    assert.equal(await b.source.waitForOtp(b.source.address, { timeoutMs: 2000 }), '777111');
    assert.notEqual(a.source.address, b.source.address);
  } finally { await smtp.close(); }
});

test('only mail from the expected sender counts when otpFrom is set (spoofed codes ignored)', needsPg, async () => {
  const { t, org, smtp, send, runRow } = await setup();
  try {
    const { source } = await createRunInbox(t.db, { id: await runRow(), orgId: org }, { domain: DOMAIN, pollMs: 50 });
    await send(source.address, 'Your code', 'code 999999', 'attacker@evil.io');
    await assert.rejects(source.waitForOtp(source.address, { timeoutMs: 800, from: /no-reply@shop\.io/i }), /No OTP/);
    await send(source.address, 'Your code', 'code 246810');
    assert.equal(await source.waitForOtp(source.address, { timeoutMs: 2000, from: /no-reply@shop\.io/i }), '246810');
  } finally { await smtp.close(); }
});

// ---------- end-to-end ----------
/** A site with email-OTP login: it emails the code to whatever address was typed, through our SMTP server. */
function otpSite(sitePort: number, smtpPort: number) {
  const codes = new Map<string, string>();
  const srv = http.createServer((q, s) => {
    let b = ''; q.on('data', c => b += c); q.on('end', async () => {
      const f = new URLSearchParams(b); const u = new URL(q.url!, 'http://x');
      s.setHeader('content-type', 'text/html');
      if (u.pathname === '/login') return s.end(`<form method=post action=/send><input type=email name=email><button>Send code</button></form>`);
      if (u.pathname === '/send') {
        const email = f.get('email')!; const code = String(randomInt(100000, 999999)); codes.set(email, code);
        await nodemailer.createTransport({ host: '127.0.0.1', port: smtpPort, secure: false, ignoreTLS: true }).sendMail({ from: 'no-reply@shop.io', to: email, subject: 'Your code', text: `Your code is ${code}` });
        return s.end(`<form method=post action=/verify><input type=hidden name=email value="${email}"><input name=otp autocomplete=one-time-code><button>Verify</button></form>`);
      }
      if (u.pathname === '/verify') {
        if (codes.get(f.get('email')!) === f.get('otp')) { s.writeHead(302, { location: '/dashboard', 'set-cookie': 'sid=ok; Path=/' }); return s.end(); }
        return s.end('<p>Wrong code</p><form method=post action=/verify><input name=otp autocomplete=one-time-code><button>Verify</button></form>');
      }
      if (!/sid=ok/.test(q.headers.cookie ?? '')) { s.writeHead(302, { location: '/login' }); return s.end(); }
      s.end('<h1>Dashboard</h1>');
    });
  });
  return new Promise<http.Server>(r => srv.listen(sitePort, '127.0.0.1', () => r(srv)));
}

test('E2E (in-process engine): email-OTP login through the hosted inbox; inbox empty afterwards', { ...needsPg, ...nonRoot }, async () => {
  const { t, org, key, smtp, smtpPort } = await setup();
  const site = await otpSite(5971, smtpPort);
  try {
    const r = await t.app.inject({ method: 'POST', url: '/v1/runs', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: { url: 'http://127.0.0.1:5971/dashboard', maxPages: 1, otpSecurity: false, auth: { loginUrl: 'http://127.0.0.1:5971/login', otp: 'email' } } });
    // private target: this platform instance doesn't allow it, so submit directly for the e2e
    const id = r.statusCode === 202 ? r.json().id : (await t.db.query(`insert into runs (org_id, target_url, config) values ($1, $2, $3) returning id`,
      [org, 'http://127.0.0.1:5971/dashboard', { url: 'http://127.0.0.1:5971/dashboard', maxPages: 1, otpSecurity: false, auth: { loginUrl: 'http://127.0.0.1:5971/login', otp: 'email' } }])).rows[0].id;
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true,
      inboxFor: run => createRunInbox(t.db, run, { domain: DOMAIN, pollMs: 100 }) });
    assert.equal(await w.runOnce(), true);
    const row = (await t.db.query('select status, summary, error from runs where id = $1', [id])).rows[0];
    assert.equal(row.summary?.auth?.loggedIn, true, JSON.stringify(row));
    assert.match(row.summary.auth.identifier, /^run-[a-z0-9]{20}@inbox\.testpilot\.test$/);
    assert.equal((await t.db.query('select count(*)::int n from inbox_addresses')).rows[0].n, 0, 'address + mail deleted when the run ended');
  } finally { site.closeAllConnections(); site.close(); await smtp.close(); }
});

test('E2E (container protocol): the real worker entry point gets its OTP from the host over stdio, with no database access', { ...needsPg, ...nonRoot }, async () => {
  const { t, org, smtp, smtpPort, runRow } = await setup();
  const site = await otpSite(5972, smtpPort);
  try {
    const runId = await runRow();
    const inbox = await createRunInbox(t.db, { id: runId, orgId: org }, { domain: DOMAIN, pollMs: 100 });
    const run = { id: runId, startedAt: new Date().toISOString(), status: 'running' as const, pagesVisited: [], findings: [], requests: [], steps: [], artifacts: [] };
    const res = await runInContainer({ url: 'http://127.0.0.1:5972/dashboard', maxPages: 1, otpSecurity: false, allowPrivate: true, auth: { loginUrl: 'http://127.0.0.1:5972/login', otp: 'email', otpFrom: 'no-reply@shop.io' } } as any,
      run as any, { ...defaultContainerOptions(), docker: join(process.cwd(), 'test/fixtures/fake-docker.sh'), outRoot: t.outRoot, timeoutMs: 120_000 }, { email: inbox.source });
    assert.equal(res.auth?.loggedIn, true, JSON.stringify({ status: res.status, error: res.error, findings: res.findings?.map(f => f.message) }));
    await inbox.done();
  } finally { site.closeAllConnections(); site.close(); await smtp.close(); }
});

test('container protocol abuse: forged / flooding OTP requests from a compromised container get nothing but their own run\'s codes', needsPg, async () => {
  const { t, org, smtp, send, runRow } = await setup();
  try {
    const mine = await createRunInbox(t.db, { id: await runRow(), orgId: org }, { domain: DOMAIN, pollMs: 50 });
    const other = await createRunInbox(t.db, { id: await runRow(), orgId: org }, { domain: DOMAIN, pollMs: 50 });
    await send(other.source.address, 'code', 'Other run code 135791');
    await send(mine.source.address, 'code', 'My code 246802');
    // A "container" that sends hostile requests, then prints what it learned as its result.
    const { writeFileSync, mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'tp-evil-')); const evil = join(dir, 'evil-docker.sh');
    writeFileSync(evil, `#!/usr/bin/env bash
if [ "$1" = "kill" ]; then exit 0; fi
exec node -e '
const rl = require("readline").createInterface({ input: process.stdin }); const got = [];
let n = 0;
rl.on("line", l => { if (n++ === 0) {
  const w = s => process.stdout.write("\\nTP_OTP_WAIT " + s + "\\n");
  w(JSON.stringify({ id: 1, to: "${other.source.address}", timeoutMs: 1500, from: "(a+)+$" }));
  w("{not json"); w(JSON.stringify({ id: -5 })); w(JSON.stringify({ id: 2, timeoutMs: 1e12, length: 999 }));
  for (let i = 3; i < 30; i++) w(JSON.stringify({ id: i, timeoutMs: 1000 }));
  setTimeout(() => { process.stdout.write("\\nTP_RESULT " + JSON.stringify({ id: "x", status: "passed", pagesVisited: [], findings: got.map(m => ({ type: "x", severity: "info", message: JSON.stringify(m) })), requests: [], steps: [], artifacts: [] }) + "\\n"); process.exit(0); }, 4000);
} else got.push(JSON.parse(l)); });'
`, { mode: 0o755 });
    const run = { id: (await runRow()), startedAt: '', status: 'running' as const, pagesVisited: [], findings: [], requests: [], steps: [], artifacts: [] };
    const started = Date.now();
    const res = await runInContainer({ url: 'https://x.io' } as any, run as any, { ...defaultContainerOptions(), docker: evil, outRoot: t.outRoot, timeoutMs: 20_000 }, { email: mine.source });
    const replies = res.findings.map(f => JSON.parse(f.message));
    const codes = replies.filter((r: any) => r.code).map((r: any) => r.code);
    assert.ok(codes.every((c: string) => c === '246802'), `only its own run's code: ${JSON.stringify(codes)}`);
    assert.ok(!JSON.stringify(replies).includes('135791'), 'never another run\'s code');
    assert.ok(replies.some((r: any) => /too many OTP requests/.test(r.error)), 'flood refused');
    assert.ok(replies.length <= 30); assert.ok(Date.now() - started < 15_000, 'the hostile regex (ReDoS) was never used');
  } finally { await smtp.close(); }
});
