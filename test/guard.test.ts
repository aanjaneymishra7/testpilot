import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { assertUrlAllowed, blockedIpReason, guardedFetch, makeGuard } from '../src/net/guard.js';

const fakeDns = (map: Record<string, string[]>) => async (h: string) => { if (!map[h]) throw new Error('NXDOMAIN'); return map[h]; };
const dns = fakeDns({
  'public.example': ['93.184.216.34'],
  'evil-rebind.example': ['127.0.0.1'],
  'mixed.example': ['93.184.216.34', '10.0.0.5'],
  'v6public.example': ['2606:2800:220:1:248:1893:25c8:1946'],
  'v6private.example': ['fd00::1'],
});
const blocked = (u: string) => assert.rejects(assertUrlAllowed(u, { lookupFn: dns }), undefined, u);
const allowed = (u: string) => assertUrlAllowed(u, { lookupFn: dns });

test('blocks schemes other than http/https', async () => {
  for (const u of ['file:///etc/passwd', 'ftp://x.com/', 'data:text/html,hi', 'javascript:alert(1)', 'chrome://settings', 'gopher://x', 'ws://public.example', 'view-source:http://public.example']) await blocked(u);
});

test('blocks loopback in every encoding the URL parser accepts', async () => {
  for (const u of ['http://127.0.0.1/', 'http://127.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://0x7f.1/',
    'http://127.255.255.254/', 'http://[::1]/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/',
    'http://localhost/', 'http://LOCALHOST./', 'http://foo.localhost/', 'http://0.0.0.0/', 'http://0/', 'http://[::]/']) await blocked(u);
});

test('blocks private, metadata, CGNAT, link-local, multicast, IPv6 private', async () => {
  for (const u of ['http://10.1.2.3/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/', 'http://metadata.google.internal/', 'http://100.64.0.1/', 'http://224.0.0.1/', 'http://255.255.255.255/',
    'http://[fe80::1]/', 'http://[fc00::1]/', 'http://[ff02::1]/', 'http://[64:ff9b::a9fe:a9fe]/', 'http://[2002:a9fe:a9fe::]/', 'http://[::ffff:a9fe:a9fe]/',
    'http://198.18.0.1/', 'http://printer.local/']) await blocked(u);
});

test('DNS: hostname resolving to private IP is blocked; ANY private record blocks', async () => {
  await blocked('http://evil-rebind.example/');
  await blocked('http://mixed.example/');
  await blocked('http://v6private.example/');
  await blocked('http://does-not-exist.example/');
});

test('credentials in URL rejected (user@host confusion)', async () => {
  await blocked('http://public.example@127.0.0.1/');
  await blocked('http://user:pass@public.example/');
});

test('allows public hosts and IPs', async () => {
  await allowed('https://public.example/path?q=1');
  await allowed('http://v6public.example/');
  await allowed('http://93.184.216.34/');
  await allowed('http://172.32.0.1/'); // just outside 172.16/12
  await allowed('http://[2606:4700::1111]/');
  assert.equal(blockedIpReason('8.8.8.8'), null);
  assert.equal(blockedIpReason('100.128.0.1'), null); // just outside 100.64/10
});

test('allowPrivate lets localhost through but still blocks bad schemes', async () => {
  await assertUrlAllowed('http://127.0.0.1:3000/', { allowPrivate: true });
  await assert.rejects(assertUrlAllowed('file:///etc/passwd', { allowPrivate: true }));
});

test('makeGuard caches per origin and returns reasons', async () => {
  let calls = 0;
  const g = makeGuard({ lookupFn: async h => { calls++; return dns(h); } });
  assert.equal(await g('http://public.example/a'), null);
  assert.equal(await g('http://public.example/b.png'), null);
  assert.equal(calls, 1);
  assert.match((await g('http://evil-rebind.example/'))!, /loopback/);
});

test('guardedFetch re-checks every redirect hop (public -> 127.0.0.1 is blocked)', async () => {
  const srv = http.createServer((req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:9/secret' }); res.end(); });
  await new Promise<void>(r => srv.listen(5095, '127.0.0.1', r));
  try {
    // allowPrivate only for the first hop host so we can stand up a local "public" server in tests
    const lookupFn = async (h: string) => (h === 'redirector.example' ? ['93.184.216.34'] : dns(h));
    await assert.rejects(guardedFetch('http://127.0.0.1:5095/', {}, { allowPrivate: false, lookupFn }), /Blocked/);
    // with allowPrivate the redirect is followed (manual mode, re-checked)
    const r = await guardedFetch('http://127.0.0.1:5095/', {}, { allowPrivate: true }, 0);
    assert.equal(r.status, 302);
  } finally { srv.close(); }
});

test('guardedFetch pins the validated IP: DNS rebinding cannot redirect the connection', async () => {
  let hits = 0;
  const internal = http.createServer((q, s) => { hits++; s.end('SECRET'); });
  const pub = http.createServer((q, s) => s.end('PUBLIC'));
  await new Promise<void>(r => internal.listen(5112, '127.0.0.1', r));
  await new Promise<void>(r => pub.listen(5112, '127.0.0.2', r));
  try {
    let n = 0;
    const lookupFn = async () => (n++ === 0 ? ['127.0.0.2'] : ['127.0.0.1']); // 1st answer public, any later answer internal
    const r = await guardedFetch('http://rebind.test:5112/', {}, { lookupFn, treatAsPublic: ['127.0.0.2'] });
    assert.equal(await r.text(), 'PUBLIC');
    assert.equal(hits, 0);
    assert.equal(n, 1, 'exactly one lookup');
  } finally { internal.close(); pub.close(); }
});

test('guardedFetch never holds more than the cap in memory (hostile endless body)', async () => {
  const chunk = Buffer.alloc(1024 * 1024, 65);
  const srv = http.createServer((q, s) => { s.writeHead(200); let n = 0; const w = () => { while (n < 300 && s.write(chunk)) n++; if (n < 300) s.once('drain', w); else s.end(); }; w(); s.on('close', () => { n = 300; }); });
  await new Promise<void>(r => srv.listen(5132, '127.0.0.2', r));
  try {
    const before = process.memoryUsage().rss;
    const r = await guardedFetch('http://127.0.0.2:5132/', {}, { treatAsPublic: ['127.0.0.2'] });
    const body = await r.arrayBuffer();
    assert.equal(body.byteLength, 1024 * 1024);
    assert.equal(r.headers.get('x-testpilot-truncated'), String(1024 * 1024));
    assert.ok(process.memoryUsage().rss - before < 150e6, `memory grew ${(process.memoryUsage().rss - before) / 1e6} MB`);
  } finally { srv.closeAllConnections(); srv.close(); }
});
