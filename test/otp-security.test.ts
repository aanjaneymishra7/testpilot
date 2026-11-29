import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { TestInbox } from '../src/otp/inbox.js';
import { explore } from '../src/engine/explorer.js';
import { newRun } from '../src/engine/run.js';
import { checkOtpSecurity, verifySucceeded } from '../src/otp/security.js';
import http from 'node:http';

const inbox = new TestInbox();
const apps: ChildProcess[] = [];
before(async () => {
  await inbox.listen(2532);
  apps.push(spawn('node', ['demo/otp-app.mjs'], { env: { ...process.env, PORT: '5072', SMTP_PORT: '2532' }, stdio: 'ignore' }));
  apps.push(spawn('node', ['demo/otp-app.mjs'], { env: { ...process.env, PORT: '5073', SMTP_PORT: '2532', SECURE: '1' }, stdio: 'ignore' }));
  await new Promise(r => setTimeout(r, 800));
});
after(async () => { apps.forEach(a => a.kill()); await inbox.close(); });

async function scan(port: number) {
  const run = newRun();
  const { otp } = await explore({ url: `http://localhost:${port}/dashboard`, maxPages: 3, maxActionsPerPage: 0, allowPrivate: true, auth: { loginUrl: `http://localhost:${port}/login`, otp: 'email' } }, run, { email: inbox });
  assert.ok(otp, 'logged in: ' + JSON.stringify(run.findings));
  return checkOtpSecurity(otp!, run.requests, { bruteAttempts: 10, guard: { allowPrivate: true }, aggressive: true });
}

test('buggy app: finds leak, bypass, reuse and missing rate limit', async () => {
  const f = await scan(5072);
  const msgs = f.map(x => x.message).join('\n');
  assert.match(msgs, /leaked in response body/);
  assert.match(msgs, /OTP bypass/);
  assert.match(msgs, /can be reused/);
  assert.match(msgs, /No brute-force protection/);
  assert.doesNotMatch(msgs, /Incorrect OTP .* was accepted/);
  assert.ok(f.every(x => x.severity !== 'critical' || x.repro?.length), 'critical findings have repro steps');
});

test('secure app: no false positives', async () => {
  const f = await scan(5073);
  assert.deepEqual(f.filter(x => x.severity !== 'info').map(x => x.message), []);
});

test('safe mode (default): brute force is skipped with a clear note, other OTP checks still run', async () => {
  const run = newRun();
  const { otp } = await explore({ url: 'http://localhost:5072/dashboard', maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, auth: { loginUrl: 'http://localhost:5072/login', otp: 'email' } }, run, { email: inbox });
  const f = await checkOtpSecurity(otp!, run.requests, { guard: { allowPrivate: true } });
  const m = f.map(x => x.message).join('\n');
  assert.match(m, /leaked in response body/); assert.match(m, /OTP bypass/);          // passive checks still run
  assert.match(m, /Wrong-code, reuse and brute-force checks skipped/);               // anything that sends verify attempts doesn't (F9)
  assert.doesNotMatch(m, /can be reused|No brute-force protection/);
});

test('verifySucceeded reads meaning, not words', () => {
  const wrong = '{"ok":false,"error":"Invalid OTP"}';
  assert.equal(verifySucceeded(200, '{"ok":true,"error":null}', wrong), true);
  assert.equal(verifySucceeded(200, '{"success":true,"message":"No errors"}', wrong), true);
  assert.equal(verifySucceeded(200, '{"success":false}', wrong), false);
  assert.equal(verifySucceeded(200, '{"status":"error","message":"expired"}', wrong), false);
  assert.equal(verifySucceeded(200, '{"errors":["bad code"]}', wrong), false);
  assert.equal(verifySucceeded(200, '{"errors":[],"token":"x"}', wrong), true);
  assert.equal(verifySucceeded(200, '{"accessToken":"abc"}', wrong), true);
  assert.equal(verifySucceeded(401, '{"ok":true}', wrong), false);
  assert.equal(verifySucceeded(200, '<p>Invalid code</p>', '<p>x</p>'), false);
});

// Token-based app (Authorization: Bearer): before verify the client holds a "pending" token
for (const buggy of [true, false]) {
  test(`bearer-token app: OTP bypass ${buggy ? 'found when pending token works' : 'not reported when app is correct'}`, async () => {
    const srv = http.createServer((q, s) => {
      let b = ''; q.on('data', c => b += c); q.on('end', () => {
        s.setHeader('content-type', 'application/json');
        if (q.url === '/verify') return s.end(JSON.parse(b || '{}').otp === '123456' ? '{"ok":true,"token":"FULL"}' : '{"ok":false}');
        if (q.url === '/me') { const a = q.headers.authorization; const ok = a === 'Bearer FULL' || (buggy && a === 'Bearer PENDING'); s.statusCode = ok ? 200 : 401; return s.end(ok ? '{"email":"x"}' : '{}'); }
        s.end('{}');
      });
    });
    await new Promise<void>(r => srv.listen(5151, '127.0.0.1', r));
    const j = { 'content-type': 'application/json' };
    const base = 'http://127.0.0.1:5151';
    const reqs = [
      { method: 'POST', url: base + '/send', headers: { ...j, authorization: 'Bearer PENDING' }, postData: '{"email":"u@x.io"}', status: 200, responseHeaders: j, responseSample: '{}', pageUrl: '' },
      { method: 'POST', url: base + '/verify', headers: { ...j, authorization: 'Bearer PENDING' }, postData: '{"otp":"123456"}', status: 200, responseHeaders: j, responseSample: '{"ok":true}', pageUrl: '' },
      { method: 'GET', url: base + '/me', headers: { authorization: 'Bearer FULL' }, status: 200, responseHeaders: j, responseSample: '{}', pageUrl: '' },
    ];
    try {
      const f = await checkOtpSecurity({ code: '123456', identifier: 'u@x.io', preVerifyCookies: [], enteredAt: 0, appOrigin: base }, reqs, { guard: { allowPrivate: true } });
      const bypass = f.some(x => /OTP bypass/.test(x.message));
      assert.equal(bypass, buggy, f.map(x => x.message).join('\n'));
    } finally { srv.close(); }
  });
}
