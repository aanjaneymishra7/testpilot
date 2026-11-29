import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { redactHeaders, redactUrl, redactBody, redactRun, registerSecret, scrubPatterns, shapeOf, evidenceSnippet } from '../src/engine/redact.js';
import { executeRun, newRun } from '../src/engine/run.js';
import { TestInbox } from '../src/otp/inbox.js';

test('headers', () => assert.deepEqual(
  redactHeaders({ Cookie: 'sid=abc', authorization: 'Bearer xyz', 'set-cookie': 's=1', 'x-api-key': 'k', 'content-type': 'json' }),
  { Cookie: '[REDACTED]', authorization: '[REDACTED]', 'set-cookie': '[REDACTED]', 'x-api-key': '[REDACTED]', 'content-type': 'json' }));

test('urls: secret query params and credentials', () => {
  assert.equal(redactUrl('https://a.io/cb?code=123456&state=ok&access_token=t0k&page=3'), 'https://a.io/cb?code=[REDACTED]&state=[REDACTED]&access_token=[REDACTED]&page=3');
  assert.equal(redactUrl('https://u:p@a.io/x'), 'https://a.io/x');
  assert.equal(redactUrl('https://a.io/x?page=2'), 'https://a.io/x?page=2');
});

test('bodies: JSON (nested) and form-encoded', () => {
  assert.equal(redactBody('{"email":"a@b.c","password":"hunter22","otp":"123456","profile":{"api_key":"k","name":"A"},"n":null}'),
    '{"email":"a@b.c","password":"[REDACTED]","otp":"[REDACTED]","profile":{"api_key":"[REDACTED]","name":"A"},"n":null}');
  assert.equal(redactBody('user=a&pass=hunter22&remember=1'), 'user=a&pass=[REDACTED]&remember=1');
  assert.equal(redactBody('plain text'), 'plain text');
});

test('redactRun scrubs literal secrets everywhere (findings, evidence, repro, response bodies)', () => {
  const r = newRun();
  r.requests.push({ method: 'POST', url: 'https://a.io/api/otp/send', headers: { cookie: 'sid=SESSIONVALUE123' }, postData: '{"email":"a@b.c"}', status: 200,
    responseHeaders: { 'set-cookie': 'sid=NEWSESSION4567; HttpOnly' }, responseSample: '{"debug":{"value":"482913"}}', pageUrl: 'https://a.io/login' });
  r.steps.push({ action: 'fill', selector: 'otp', value: '482913', url: 'https://a.io/login' }, { action: 'fill', selector: 'password', value: 'hunter22', url: '' });
  r.findings.push({ type: 'otp-security', severity: 'critical', url: 'https://a.io/x', message: 'leaked', repro: ['The code is right there: 482913'], evidence: '{"debug":{"value":"482913"}} session NEWSESSION4567' });
  const s = JSON.stringify(redactRun(r, ['482913', 'hunter22']));
  for (const secret of ['482913', 'hunter22', 'SESSIONVALUE123', 'NEWSESSION4567']) assert.ok(!s.includes(secret), `${secret} leaked: ${s}`);
  assert.ok(s.includes('"bodyShape":{"kind":"json","shape":{"email":"string"}}'), 'body structure kept (raw bodies are not persisted)');
});

test('secrets recognised by value, in any field (JWT, keys, path tokens, error text, Aadhaar, PAN, card)', () => {
  const r = newRun();
  r.requests.push({ method: 'POST', url: 'https://a.io/reset-password/9f8e7d6c5b4a39281706f5e4d3c2b1a0', headers: {},
    postData: '{"jwt":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig","refresh":"rt_live_ABCDEFGH12345","key":"sk_live_51Habc123","note":"AKIAIOSFODNN7EXAMPLE"}',
    status: 200, responseHeaders: {}, responseSample: '{"data":{"accessJwt":"eyJhbGciOiJIUzI1NiJ9.e30.x","bearer":"BEARERVALUE999","aadhaar":"2345 6789 0123","pan":"ABCPE1234F","card":"4111 1111 1111 1111","msg":"Authorization: Bearer abcDEF123456789"}}', pageUrl: '' });
  r.error = 'Navigation failed at https://a.io/magic?t=MAGICLINKTOKEN123';
  const out = JSON.stringify(redactRun(r));
  for (const s of ['eyJzdWIiOiIxIn0', 'rt_live_ABCDEFGH12345', 'sk_live_51Habc123', 'AKIAIOSFODNN7EXAMPLE', 'e30.x', 'BEARERVALUE999', '9f8e7d6c5b4a39281706f5e4d3c2b1a0',
    'MAGICLINKTOKEN123', '2345 6789 0123', 'ABCPE1234F', '4111 1111 1111 1111', 'abcDEF123456789']) assert.ok(!out.includes(s), `${s} leaked`);
  // not over-redacting normal data
  const keep = newRun(); keep.pagesVisited.push('https://a.io/products?page=2&sort=price');
  keep.findings.push({ type: 'broken-link', severity: 'major', url: 'https://a.io/docs/getting-started', message: '404 from https://a.io/home order 12345 on 2026-11-16' });
  const k = JSON.stringify(redactRun(keep));
  for (const s of ['page=2', 'sort=price', '/docs/getting-started', 'order 12345', '2026-11-16', keep.id]) assert.ok(k.includes(s), `${s} wrongly redacted`);
});

test('raw bodies are never persisted, only shapes (defeats truncated JSON, letters-only/numeric/short/escaped tokens)', () => {
  const big = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i })) }).slice(0, -1);
  const secrets: Record<string, string> = {
    'hunter22': (big + ',"user":{"password":"hunter22"}}').slice(-1990), 'QwErTyUiOpAsDfGhJkLzXcVb': '{"t":"QwErTyUiOpAsDfGhJkLzXcVb"}',
    '8273645918273641': '{"r":"8273645918273641"}', '1Habc123xyz': 'x "sk_live_\\u00351Habc123xyz"', 'aB3dE5gH7jK9mN': '{"t":"aB3dE5gH7jK9mN"}',
    'YWRtaW46c2VjcmV0': '{"h":"YWRtaW46c2VjcmV0"}', 'Zx81mQ0pL2vT7nB4kR9w': '<input type="hidden" name="authenticity_token" value="Zx81mQ0pL2vT7nB4kR9w">',
  };
  for (const [secret, body] of Object.entries(secrets)) {
    const r = newRun();
    r.requests.push({ method: 'POST', url: 'https://a.io/x', headers: {}, postData: 'data=eyJhbGciOiJIUzI1NiJ9%2EeyJzdWIiOiIxIn0%2Esig&' + body, status: 200, responseHeaders: {}, responseSample: body, pageUrl: '' });
    const out = JSON.stringify(redactRun(r));
    assert.ok(!out.includes(secret), `${secret} leaked`); assert.ok(!out.includes('eyJzdWIiOiIxIn0'));
  }
  assert.deepEqual(shapeOf('{"user":{"email":"a@b.c","age":3,"tags":["x"],"x":null}}'), { kind: 'json', shape: { user: { email: 'string', age: 'number', tags: ['string'], x: 'null' } } });
  assert.deepEqual(shapeOf('{"a":'), { kind: 'json-truncated', bytes: 5 });
});

test('evidence is redacted BEFORE it is cut short (key-based redaction still works on big JSON)', () => {
  const body = JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => i), password: 'hunter22', otp: '482913' });
  const ev = evidenceSnippet(body, [], 300);
  assert.ok(!ev.includes('hunter22') && ev.length <= 300);
  assert.ok(!evidenceSnippet(body + 'x', ['482913'], 5000).includes('482913'), 'literal secret scrubbed from invalid JSON too');
});

test('normal URLs and IDs stay readable (no over-redaction)', () => {
  for (const u of ['https://shop.io/products/iphone-15-pro-max-256gb-blue', 'https://blog.io/2026/11/how-to-install-node22-on-ubuntu',
    'https://a.io/search?q=samsung+galaxy+s24+ultra+review2026', 'https://a.io/u/3f2b9c1e-8a7d-4e6f-9b0c-1d2e3f4a5b6c', 'https://a.io/p?page=2&sort=price&lang=hi',
    'https://a.io/orders/12345', 'https://a.io/docs#installation'])
    assert.equal(scrubPatterns(u), u, u);
  // strict mode (decision D3-a): query params not on the safe list are always redacted, even if they look harmless
  assert.equal(redactUrl('https://a.io/orders?id=ORD20261116123'), 'https://a.io/orders?id=[REDACTED]');
  assert.equal(scrubPatterns('txn 202611161234 phone 9876543210 total 2,500.00'), 'txn 202611161234 phone 9876543210 total 2,500.00');
  // ...while tokens in URLs still go
  assert.equal(redactUrl('https://a.io/reset-password/9f8e7d6c5b4a39281706f5e4d3c2b1a0'), 'https://a.io/reset-password/[REDACTED]');
  assert.equal(redactUrl('https://a.io/magic?t=MAGICLINKTOKEN123'), 'https://a.io/magic?t=[REDACTED]');
  assert.equal(redactUrl('https://a.io/v?t=Qx7Lm2Pz9Rk4Wn8Ts1Vb'), 'https://a.io/v?t=[REDACTED]');
});

test('final-round attacks: keys in shapes, DB creds in errors, readable-looking URL tokens', () => {
  const r = newRun();
  r.requests.push({ method: 'GET', url: 'https://a.io/x', headers: {}, status: 200, responseHeaders: {}, pageUrl: '',
    responseSample: '{"sessions":{"sess_9f8e7d6c5b4a39281706":{"ok":true}},"byEmail":{"ravi.kumar@gmail.com":{"plan":"pro"}},"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig":1,"userName":"x","created_at":"y","items":{"1":{"n":1},"2":{"n":2}}}' });
  const o = JSON.stringify(redactRun(r));
  for (const s of ['sess_9f8e7d6c5b4a39281706', 'ravi.kumar@gmail.com', 'eyJzdWIiOiIxIn0']) assert.ok(!o.includes(s), s);
  assert.ok(o.includes('"userName":"string"') && o.includes('"created_at":"string"') && o.includes('"items":{"<key>":{"n":"number"}}'), 'normal keys + map structure kept: ' + o);
  const ev = evidenceSnippet('connect postgres://app_user:Pr0dDbPass!@10.0.3.4:5432/main mongodb+srv://admin:M0ngoPw9@c.x.net redis://:R3disPw@cache:6379 amqp://g:Rabb1tPw@mq password=Hunter22 token: abc123xyz api_key="k_9988"', [], 2000);
  for (const s of ['Pr0dDbPass!', 'M0ngoPw9', 'R3disPw', 'Rabb1tPw', 'Hunter22', 'abc123xyz', 'k_9988']) assert.ok(!ev.includes(s), `${s} in ${ev}`);
  assert.ok(ev.includes('app_user') && ev.includes('10.0.3.4'), 'non-secret parts kept');
  for (const [u, s] of [['https://a.io/v?t=ab+cD9/ef3GhIj+KlmN0pQ==', 'cD9'], ['https://a.io/reset?r=8273645918273641', '8273645918273641'], ['https://a.io/verify/Qx7Lm2Pz9Rk4Wn8T', 'Qx7Lm2Pz9Rk4Wn8T'],
    ['https://a.io/i/tx_8273645918273641', 'tx_8273645918273641'], ['https://a.io/a?k=xkq-zpt-mrw-7f3-b9q', 'xkq-zpt'], ['https://a.io/p/xkq-zpt-mrw-7f3-b9q', 'xkq-zpt'], ['https://a.io/cb#access_token=abc', 'abc']])
    assert.ok(!redactUrl(u).includes(s), `${u} -> ${redactUrl(u)}`);
});

test('mid-run: a registered OTP is redacted before the run finishes (what the API serves while polling)', () => {
  const r = newRun();
  registerSecret(r, '482913');
  r.findings.push({ type: 'otp-security', severity: 'critical', url: 'x', message: 'leak', repro: ['The code is right there: 482913'] });
  assert.ok(!JSON.stringify(redactRun(r)).includes('482913'));
});

// End-to-end: real OTP login, then scan every file on disk
const inbox = new TestInbox();
let app: ChildProcess;
before(async () => {
  await inbox.listen(2541);
  app = spawn('node', ['demo/otp-app.mjs'], { env: { ...process.env, PORT: '5074', SMTP_PORT: '2541' }, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
});
after(async () => { app.kill(); await inbox.close(); });

test('e2e: no session cookie, OTP or password in any output file; files are owner-only', async () => {
  const r = await executeRun({ url: 'http://localhost:5074/dashboard', maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-redact',
    auth: { loginUrl: 'http://localhost:5074/login', otp: 'email', password: 'Sup3rSecretPw!' } }, newRun(), { email: inbox });
  assert.equal(r.auth?.loggedIn, true, JSON.stringify(r.findings));
  // the raw secrets we must not find:
  const mails = inbox.all();
  const otps = mails.map(m => m.text.match(/\d{6}/)![0]);
  const dir = join('/tmp/tp-redact', r.id);
  const files: string[] = [];
  const walk = async (d: string) => { for (const e of await readdir(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) await walk(p); else files.push(p); } };
  await walk(dir);
  assert.ok(files.length >= 4);
  const sidRe = /sid=[a-f0-9]{16}/;
  for (const f of files.filter(f => !f.endsWith('.png'))) {
    const t = await readFile(f, 'utf8');
    assert.doesNotMatch(t, sidRe, `${f} has a session cookie`);
    for (const o of otps) assert.ok(!t.includes(o), `${f} contains OTP ${o}`);
    assert.ok(!t.includes('Sup3rSecretPw!'), `${f} contains password`);
  }
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  for (const f of files) assert.equal((await stat(f)).mode & 0o777, 0o600, f);
  // and the in-memory result (what the API serves) is clean too
  assert.doesNotMatch(JSON.stringify(r), sidRe);
  for (const o of otps) assert.ok(!JSON.stringify(r).includes(o));
});
