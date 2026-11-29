/**
 * Step 2: the egress proxy decrypts HTTPS (per-run key, trusted only by this run's Chrome) and is the one checkpoint
 * every browser channel must cross. These tests drive the proxy ALONE (no Playwright routing, no worker switch-off),
 * to prove it is a complete layer by itself.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'playwright-core';
import { startEgressProxy } from '../src/net/egressProxy.js';
import { launchBrowser } from '../src/engine/browser.js';
import { safeModeVerdict } from '../src/engine/safety.js';
import { executeRun, newRun } from '../src/engine/run.js';

const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const dir = mkdtempSync(join(tmpdir(), 'tp-tls-'));
// An upstream HTTPS site with a cert from a test CA (the proxy runs with insecureTls for most tests; strict mode tested separately)
const sh = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
sh(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Test Upstream CA']);
sh(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=127.0.0.2']);
writeFileSync(join(dir, 'ext.cnf'), 'subjectAltName=IP:127.0.0.2,DNS:shop.test\n');
sh(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '2', '-extfile', 'ext.cnf']);

const hits: string[] = [];
const wk = (c: string) => `URL.createObjectURL(new Blob([${JSON.stringify(c)}],{type:'text/javascript'}))`;
const HOSTILE = `<!doctype html><h1>shop</h1><script>
  try { new SharedWorker(${wk("fetch('https://127.0.0.2:6511/api/items/3',{method:'DELETE'})")}); } catch (e) {}
  try { new Worker(${wk("const w=new WebSocket('wss://127.0.0.2:6511/socket');w.onopen=()=>w.send('{\"op\":\"delete\"}')")}); } catch (e) {}
  const s = document.createElement('script'); s.src = '/api/items/7/delete?callback=cb'; document.head.appendChild(s);
  const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/api/items/8/destroy'; document.head.appendChild(l);
  new FontFace('x', 'url(/api/items/12/archive)').load().catch(() => {});
  fetch('/api/items/15', { headers: { 'x-method': 'PUT' } });
  navigator.sendBeacon('/api/track', 'x');
  fetch('/go/7');
</script>`;
const site = https.createServer({ key: readFileSync(join(dir, 'srv.key')), cert: readFileSync(join(dir, 'srv.pem')) }, (q, s) => {
  hits.push(`${q.method} ${q.url}`);
  if (q.url === '/go/7') { s.writeHead(302, { location: '/api/items/7/delete?confirm=1' }); return s.end(); }
  s.setHeader('content-type', 'text/html'); s.end(q.url === '/' ? HOSTILE : '');
});
site.on('upgrade', (req, sock) => {
  hits.push('WS ' + req.url); sock.on('error', () => {});
  const a = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${a}\r\n\r\n`);
  sock.on('data', () => hits.push('WS-FRAME'));
});
let browser: Browser | undefined;
before(() => new Promise<void>(r => site.listen(6511, '127.0.0.2', r)));
after(async () => { await browser?.close(); site.closeAllConnections(); site.close(); });

async function visit(policy: (m: string, u: string, h: Record<string, string>) => string | null, extra: { spki?: boolean } = {}) {
  hits.length = 0;
  const blocked: string[] = [];
  const p = await startEgressProxy({ treatAsPublic: ['127.0.0.2'] }, () => {}, ['https://127.0.0.2:6511/'], (m, u, h) => { const w = policy(m, u, h); if (w) blocked.push(`${m} ${u}`); return w; }, { insecureTls: true });
  const { browser: b } = await launchBrowser({ proxy: p.proxy, args: extra.spki === false ? p.chromeArgs.filter(a => !a.includes('spki')) : p.chromeArgs });
  try {
    const pg = await (await b.newContext()).newPage();   // NO route guard, NO worker switch-off: the proxy alone
    const res = await pg.goto('https://127.0.0.2:6511/', { timeout: 10000 }).then(() => 'loaded', e => e.message.split('\n')[0]);
    await pg.waitForTimeout(2500);
    return { res, blocked, hits: [...hits] };
  } finally { await b.close(); await p.close(); }
}

test('proxy ALONE in safe mode stops every channel over HTTPS: SharedWorker, worker WSS, JSONP, stylesheet, font, override header, beacon, redirect', nonRoot, async () => {
  const r = await visit(safeModeVerdict);
  assert.equal(r.res, 'loaded');
  const writes = r.hits.filter(h => h !== 'GET /' && h !== 'GET /go/7' && !/favicon/.test(h));
  assert.deepEqual(writes, [], 'server received: ' + r.hits.join(' | '));
  for (const want of [/DELETE .*\/api\/items\/3/, /socket/, /items\/7\/delete\?callback/, /items\/8\/destroy/, /items\/12\/archive/, /api\/items\/15/, /POST .*\/api\/track/, /items\/7\/delete\?confirm/])
    assert.ok(r.blocked.some(b => want.test(b)), `${want} not seen/blocked by the proxy: ${r.blocked.join(' | ')}`);
});

test('control: the same page with writes allowed DOES deliver them (so the test above is meaningful); wss WebSockets relay correctly', nonRoot, async () => {
  const r = await visit(() => null);
  for (const want of [/^DELETE \/api\/items\/3/, /^WS \/socket/, /^WS-FRAME/, /^GET \/api\/items\/7\/delete\?callback/, /^POST \/api\/track/, /^GET \/api\/items\/7\/delete\?confirm/])
    assert.ok(r.hits.some(h => want.test(h)), `${want} missing: ${r.hits.join(' | ')}`);
});

test('trust is scoped: a Chrome without this run\'s key fingerprint rejects the interception certificate', nonRoot, async () => {
  const r = await visit(() => null, { spki: false });
  assert.match(r.res, /ERR_CERT_AUTHORITY_INVALID/);
});

test('upstream TLS is verified for real: untrusted cert rejected unless insecureTls; trusted CA accepted', async () => {
  const probe = join(dir, 'probe.mts');
  writeFileSync(probe, `
import { startEgressProxy } from '${process.cwd()}/src/net/egressProxy.ts';
import net from 'node:net'; import tls from 'node:tls';
let code = 'ok';
const p = await startEgressProxy({ treatAsPublic: ['127.0.0.2'] }, () => {}, ['https://127.0.0.2:6511/'], () => null, { insecureTls: process.argv[2] === 'insecure', onTlsError: (u, c) => { code = c; } });
const s = net.connect(p.port, '127.0.0.1', () => s.write('CONNECT 127.0.0.2:6511 HTTP/1.1\\r\\nProxy-Authorization: ' + p.authHeader + '\\r\\n\\r\\n'));
s.once('data', () => { const t = tls.connect({ socket: s, rejectUnauthorized: false }, () => t.write('GET / HTTP/1.1\\r\\nHost: 127.0.0.2:6511\\r\\nConnection: close\\r\\n\\r\\n')); let o = ''; t.on('data', d => o += d); t.on('close', async () => { console.log('RESULT', o.split('\\r\\n')[0], code); await p.close(); process.exit(0); }); });
`);
  // async spawn: this test process also serves the upstream site, so it must not block while the probe runs
  const run = (extraCa: boolean, mode: string) => new Promise<string>(res => {
    const c = spawn('npx', ['tsx', probe, mode], { env: { ...process.env, ...(extraCa ? { NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') } : {}) } });
    let o = ''; c.stdout.on('data', d => o += d); const t = setTimeout(() => c.kill(), 30000); c.on('close', () => { clearTimeout(t); res(o); });
  });
  assert.match(await run(false, 'strict'), /RESULT HTTP\/1.1 502 .*UNABLE_TO_VERIFY/);
  assert.match(await run(true, 'strict'), /RESULT HTTP\/1.1 200 /);
  assert.match(await run(false, 'insecure'), /RESULT HTTP\/1.1 200 /);
});

test('no domain fronting: Host header or SNI for a different host than the checked tunnel is refused', async () => {
  const p = await startEgressProxy({ treatAsPublic: ['127.0.0.2'] }, () => {}, ['https://127.0.0.2:6511/'], () => null, { insecureTls: true });
  const tunnel = () => new Promise<net.Socket>(r => { const s = net.connect(p.port, '127.0.0.1', () => s.write(`CONNECT 127.0.0.2:6511 HTTP/1.1\r\nProxy-Authorization: ${p.authHeader}\r\n\r\n`)); s.once('data', () => r(s)); });
  try {
    // Host header names another site
    const t1 = tls.connect({ socket: await tunnel(), rejectUnauthorized: false });
    const out1 = await new Promise<string>(r => { t1.on('secureConnect', () => t1.write('GET / HTTP/1.1\r\nHost: internal.corp:6511\r\nConnection: close\r\n\r\n')); let o = ''; t1.on('data', d => o += d); t1.on('close', () => r(o)); });
    assert.match(out1, /^HTTP\/1\.1 421/);
    // SNI names another site
    const t2 = tls.connect({ socket: await tunnel(), servername: 'evil.example', rejectUnauthorized: false });
    const out2 = await new Promise<string>(r => { t2.on('secureConnect', () => t2.write('GET / HTTP/1.1\r\nHost: 127.0.0.2:6511\r\n\r\n')); let o = ''; t2.on('data', d => o += d); t2.on('close', () => r(o)); t2.on('error', () => r(o)); });
    assert.doesNotMatch(out2, /^HTTP\/1\.1 200/);
  } finally { await p.close(); }
});

test('full engine over HTTPS in safe mode: redirect to /delete stopped at the proxy, nothing written; interception keys never touch disk', nonRoot, async () => {
  hits.length = 0;
  const out = mkdtempSync(join(tmpdir(), 'tp-s2out-'));
  const run = await executeRun({ url: 'https://127.0.0.2:6511/', maxPages: 2, maxActionsPerPage: 0, outputDir: out, insecureTls: true } as any, newRun(), { guard: { treatAsPublic: ['127.0.0.2'] } });
  await new Promise(r => setTimeout(r, 1000));
  assert.deepEqual(hits.filter(h => /delete|destroy|archive|DELETE|POST|WS|items\/15/.test(h)), [], hits.join(' | '));
  assert.ok(run.findings.some(f => /Safe mode blocked/.test(f.message)), 'blocks are reported');
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : [readFileSync(join(d, e.name), 'latin1')]);
  assert.ok(!walk(out).some(c => /PRIVATE KEY/.test(c)), 'no private key in any output file');
});
