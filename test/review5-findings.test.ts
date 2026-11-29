/** Regression tests for the fifth review: P1 (private-target check failed open), M1/M2 (cloud metadata gaps). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { assertUrlAllowed, isPrivateTarget, metadataReason, guardedFetch } from '../src/net/guard.js';
import { executeRun, newRun } from '../src/engine/run.js';

const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const fail = async () => { throw new Error('SERVFAIL'); };

test('P1: a failed or unclear lookup counts as PUBLIC (private addresses stay blocked); the check never throws', async () => {
  assert.equal(await isPrivateTarget('http://public.example/', { lookupFn: fail }), false, 'DNS failure');
  assert.equal(await isPrivateTarget('http://public.example/', { lookupFn: async () => [] }), false, 'empty answer');
  assert.equal(await isPrivateTarget('http://mixed.example/', { lookupFn: async () => ['8.8.8.8', '127.0.0.1'] }), false, 'mixed public+private');
  assert.equal(await isPrivateTarget('http://public.example/', { lookupFn: async () => ['8.8.8.8'] }), false);
  assert.equal(await isPrivateTarget('http://meta.example/', { lookupFn: async () => ['169.254.169.254'] }), false, 'metadata is not a "private target"');
  for (const bad of ['', 'not a url', 'file:///etc/passwd', 'javascript:alert(1)', 'http://[zz::1]/', 'http://%zz/', 'http://' + 'a'.repeat(5000) + '/'])
    assert.equal(await isPrivateTarget(bad, { lookupFn: fail }), false, bad);
  // ...while real private targets are still recognised
  for (const u of ['http://localhost:3000/', 'http://app.localhost/', 'http://127.0.0.1:5000/', 'http://10.1.2.3/', 'http://192.168.1.5:8080/', 'http://[::1]:3000/'])
    assert.equal(await isPrivateTarget(u), true, u);
  assert.equal(await isPrivateTarget('http://lan.example/', { lookupFn: async () => ['10.0.0.5', '10.0.0.6'] }), true, 'all-private answer');
  assert.equal(await isPrivateTarget('http://127.0.0.2/', { treatAsPublic: ['127.0.0.2'] }), false);
});

test('P1 end-to-end (reviewer PoC): a public site whose first lookup fails still gets private addresses blocked', nonRoot, async () => {
  const site = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('<h1>public site</h1>'); });
  await new Promise<void>(r => site.listen(7601, '127.0.0.2', r));
  let n = 0;
  const flaky = async () => { if (n++ === 0) throw new Error('SERVFAIL (transient)'); return ['127.0.0.2']; };
  try {
    const run = await executeRun({ url: 'http://flaky.example:7601/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-r5', knowledgeDir: '/x' } as any,
      newRun(), { guard: { treatAsPublic: ['127.0.0.2'], lookupFn: flaky } });
    assert.ok(run.findings.some(f => /site under test is public/.test(f.message)), 'private addresses were blocked for this public target');
    assert.notEqual(run.status, 'error', run.error);
  } finally { site.close(); }
});

const METADATA = [
  '169.254.169.254', '169.254.170.2', '169.254.0.23', '168.63.129.16', '100.100.100.200', '192.0.0.192',
  'fd00:ec2::254', 'fd20:ce::254', 'fe80::1',
  // the same addresses hidden inside IPv6
  '::ffff:168.63.129.16', '::ffff:a83f:8110', '::a83f:8110', '64:ff9b::a83f:8110', '64:ff9b:1::a83f:8110', '2002:a83f:8110::1',
  '::ffff:100.100.100.200', '64:ff9b::6464:64c8', '::ffff:169.254.169.254', '2002:a9fe:a9fe::',
];

test('M1/M2: every cloud metadata / host-agent address is blocked in EVERY mode, in every encoding', async () => {
  for (const ip of METADATA) {
    assert.ok(metadataReason(ip), `metadataReason(${ip})`);
    const u = ip.includes(':') ? `http://[${ip}]/` : `http://${ip}/`;
    for (const opts of [{}, { allowPrivate: true }, { treatAsPublic: [ip] }, { allowPrivate: true, treatAsPublic: [ip] }])
      await assert.rejects(assertUrlAllowed(u, opts), /metadata|host agent|link-local/, `${u} ${JSON.stringify(opts)}`);
  }
  // hostnames that resolve to them
  for (const ip of ['168.63.129.16', '100.100.100.200', '169.254.169.254'])
    await assert.rejects(assertUrlAllowed('http://innocent.example/', { allowPrivate: true, lookupFn: async () => [ip] }), /metadata|host agent|link-local/, ip);
  for (const name of ['metadata.google.internal', 'metadata.azure.com', 'metadata.tencentyun.com', 'instance-data.ec2.internal'])
    await assert.rejects(assertUrlAllowed(`http://${name}/`, { allowPrivate: true, lookupFn: async () => ['10.0.0.1'] }), /metadata/, name);
  // not over-blocking: neighbours of the exact addresses and ordinary private/public addresses
  for (const ip of ['168.63.129.17', '100.100.100.201', '192.0.0.193', '8.8.8.8']) assert.equal(metadataReason(ip), null, ip);
  await assertUrlAllowed('http://127.0.0.1:3000/', { allowPrivate: true });
  await assertUrlAllowed('http://10.1.2.3/', { allowPrivate: true });
  await assertUrlAllowed('http://8.8.8.8/');
});

test('M1: API replays (guardedFetch) and the container firewall also block Azure WireServer', async () => {
  await assert.rejects(guardedFetch('http://168.63.129.16/machine?comp=goalstate', {}, { allowPrivate: true }), /host agent/);
  await assert.rejects(guardedFetch('http://innocent.example/', {}, { lookupFn: async () => ['168.63.129.16'] }), /host agent/);
  const fw = readFileSync('infra/egress-firewall.sh', 'utf8');
  assert.match(fw, /168\.63\.129\.16\/32/);
  for (const range of ['169.254.0.0/16', '100.64.0.0/10', '192.0.0.0/24']) assert.ok(fw.includes(range), range); // Alibaba / Oracle covered by these
});

test('metadataReason never throws on garbage (fails closed only for addresses it cannot parse)', () => {
  for (const g of ['', 'x', '999.1.1.1', '::::', 'fe80::1%eth0', '1.2.3']) assert.doesNotThrow(() => metadataReason(g), g);
});

test('cleanup: a run stopped by its time limit never leaves the egress proxy (or anything else) listening', nonRoot, async () => {
  const listening = () => (process as any)._getActiveHandles().filter((h: any) => typeof h?.address === 'function' && h.listening).map((h: any) => JSON.stringify(h.address())).sort().join(' ');
  let n = 0;
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<a href="/p${++n}">next</a>`); });
  await new Promise<void>(r => srv.listen(5891, '127.0.0.1', r));
  try {
    // warm-up: the shared OTP inbox (one per process, by design) opens on the first run
    await executeRun({ url: 'http://127.0.0.1:5891/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-r5c' } as any, newRun());
    const base = listening();
    for (let i = 0; i < 6; i++) {
      await executeRun({ url: 'http://127.0.0.1:5891/', maxPages: 1000, maxActionsPerPage: 0, allowPrivate: true, maxRunMs: 800 + i * 150, outputDir: '/tmp/tp-r5c' } as any, newRun());
      assert.equal(listening(), base, `run ${i} left a server listening`);
    }
  } finally { srv.closeAllConnections(); srv.close(); }
});
