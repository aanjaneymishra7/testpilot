import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { sameOrigin, isAppUrl, untestedSiblings, validateApiOrigins, ConfigError } from '../src/net/guard.js';
import { executeRun as runIt, newRun as nr } from '../src/engine/run.js';
import { fuzzApis } from '../src/engine/apiFuzz.js';
import { checkOtpSecurity } from '../src/otp/security.js';

test('sameOrigin: exact match only', () => {
  const o = 'http://localhost:5055';
  for (const bad of ['http://localhost:5055.evil.com/x', 'http://localhost:50551/', 'https://localhost:5055/', 'http://localhost:5055@evil.com/', 'http://evil.com/?http://localhost:5055', 'not a url'])
    assert.ok(!sameOrigin(bad, o), bad);
  for (const good of ['http://localhost:5055/', 'http://LOCALHOST:5055/a?b', 'http://localhost:5055/x#y']) assert.ok(sameOrigin(good, o), good);
  assert.ok(sameOrigin('https://a.com/', 'https://a.com:443/'));
  assert.ok(!sameOrigin('data:text/html,a', 'data:text/html,b'), 'opaque origins never equal');
  assert.ok(!sameOrigin('file:///a', 'file:///etc/passwd'));
});

// "evil" server records anything it receives, especially credentials
let evilHits: Array<{ url: string; cookie?: string; auth?: string }> = [];
const evil = http.createServer((req, res) => { evilHits.push({ url: req.url!, cookie: req.headers.cookie, auth: req.headers.authorization }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
before(() => new Promise<void>(r => evil.listen(5101, '127.0.0.1', r)));
after(() => evil.close());

const json = { 'content-type': 'application/json' };
const cap = (url: string, extra: object = {}) => ({ method: 'POST', url, headers: { cookie: 'sid=LIVESESSION', authorization: 'Bearer LIVETOKEN', 'content-type': 'application/json' }, postData: '{"a":1}', status: 200, responseHeaders: json, responseSample: '{}', pageUrl: '', ...extra });

test('API fuzzer never replays captured credentials to a lookalike origin', async () => {
  evilHits = [];
  // target is http://localhost:5100 ; the lookalike http://localhost:5101 shares the "http://localhost:510" prefix trick
  await fuzzApis([cap('http://localhost:51010/x'), cap('http://localhost:5101/api/users/1')], 'http://localhost:510', { allowPrivate: true });
  assert.deepEqual(evilHits, []);
});

test('OTP checks never replay to third-party origins', async () => {
  evilHits = [];
  await checkOtpSecurity({ code: '123456', identifier: 'u@x.io', preVerifyCookies: [], enteredAt: 0, appOrigin: 'http://localhost:5100' },
    [cap('http://127.0.0.1:5101/analytics', { postData: '{"otp":"123456"}' })], { guard: { allowPrivate: true }, bruteAttempts: 2 }); // different host = third party
  assert.deepEqual(evilHits, []);
});

test('isAppUrl: exact origin by default; siblings only when listed (shared platforms!)', () => {
  const app = 'https://app.example.co.in/login';
  assert.ok(isAppUrl('https://app.example.co.in/api', app));
  assert.ok(!isAppUrl('https://api.example.co.in/v1', app), 'sibling not automatic');
  assert.ok(isAppUrl('https://api.example.co.in/v1', app, ['https://api.example.co.in']), 'explicit origin');
  assert.ok(isAppUrl('https://api.example.co.in/v1', app, ['*.example.co.in']), 'wildcard');
  assert.ok(isAppUrl('http://x.example.co.in:8443/v1', app, ['*.example.co.in']), 'wildcard any port');
  assert.ok(!isAppUrl('https://example.co.in.evil.com/', app, ['*.example.co.in']), 'wildcard is not a prefix match');
  assert.ok(!isAppUrl('https://evilexample.co.in/', app, ['*.example.co.in']));
  for (const d of ['zendesk.com', 'atlassian.net', 'slack.com', 'sharepoint.com', 'wordpress.com', 'amazonaws.com'])
    assert.ok(!isAppUrl(`https://attacker.${d}/x`, `https://victim.${d}/login`), d);
  assert.ok(isAppUrl('http://localhost:9999/x', 'http://localhost:5000/'), 'same host any port for localhost');
  assert.ok(!isAppUrl('http://127.0.0.1:9999/x', 'http://localhost:5000/'));
  assert.ok(isAppUrl('http://127.0.0.1:9999/x', 'http://127.0.0.1:5000/'), 'loopback IP any port');
  assert.ok(!isAppUrl('http://203.0.113.5:22/', 'http://203.0.113.5:8080/'), 'public IP: other ports are not the app');
});

test('apiOrigins validation: public-suffix wildcards, paths and junk are rejected', async () => {
  for (const bad of ['*.com', '*.co.in', 'https://*.com', '*.github.io', '*.vercel.app', 'https://*.example.com/api', 'https://api.example.com/v1', 'https://api.example.com?x=1', 'ftp://x.com', 'not a url'])
    assert.throws(() => validateApiOrigins([bad]), ConfigError, bad);
  assert.deepEqual(validateApiOrigins(['*.example.com', 'https://*.example.co.in', 'https://api.example.com', 'http://localhost:8080', '*.mine.github.io']), ['*.example.com', 'https://*.example.co.in', 'https://api.example.com', 'http://localhost:8080', '*.mine.github.io']);
  const r = await runIt({ url: 'http://127.0.0.1:1/', apiOrigins: ['*.com'], allowPrivate: true, outputDir: `/tmp/tp-cfg-${process.getuid?.()}` }, nr());
  assert.equal(r.status, 'error'); assert.match(r.error ?? '', /public suffix/);
});

test('untested sibling APIs are reported, not silently skipped', () => {
  const urls = ['https://app.example.com/', 'https://api.example.com/v1/me', 'https://cdn.other.com/x.js', 'https://api.example.com/v1/x'];
  assert.deepEqual(untestedSiblings(urls, 'https://app.example.com/'), ['https://api.example.com']);
  assert.deepEqual(untestedSiblings(urls, 'https://app.example.com/', ['https://api.example.com']), []);
});

test('OTP checks work on a listed sibling API (apiOrigins: *.example.test); third party untouched', async () => {
  // app.example.test (login) and api.example.test (API) both pinned to 127.0.0.1 via lookupFn; evil.test is a third party
  let apiHits = 0; evilHits = [];
  const api = http.createServer((q, s) => { apiHits++; let b = ''; q.on('data', c => b += c); q.on('end', () => { s.writeHead(200, json); s.end(JSON.parse(b || '{}').otp === '123456' ? '{"ok":true}' : '{"ok":false}'); }); });
  await new Promise<void>(r => api.listen(5113, '127.0.0.1', r));
  try {
    const lookupFn = async (h: string) => ['127.0.0.1'];
    const guard = { allowPrivate: true, lookupFn };
    const f = await checkOtpSecurity({ code: '123456', identifier: 'u@x.io', preVerifyCookies: [], enteredAt: 0, appOrigin: 'http://app.example.test:5100' },
      [cap('http://evil.test:5101/collect', { postData: '{"otp":"123456"}' }), { ...cap('http://api.example.test:5113/verify', { postData: '{"otp":"123456"}' }), headers: json }],
      { guard, bruteAttempts: 3, extraOrigins: ['*.example.test'], aggressive: true });
    const m = f.map(x => x.message).join('\n');
    assert.match(m, /can be reused/, m);
    assert.ok(apiHits > 0);
    assert.deepEqual(evilHits, []);
  } finally { api.close(); }
});

test('unwritable output folder -> clean error result, no throw', async () => {
  const r = await runIt({ url: 'http://127.0.0.1:1/', allowPrivate: true, outputDir: '/dev/null/x' }, nr());
  assert.equal(r.status, 'error'); assert.match(r.error ?? '', /Cannot create output folder/);
});
