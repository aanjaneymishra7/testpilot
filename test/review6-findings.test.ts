/** Round 6 findings: login must be proven, wrong passwords typed once, tenant lockout, retention, insecureTls scope, site approval. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { executeRun, newRun } from '../src/engine/run.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

/** A password-login site. twoStep: identifier on one screen, password on the next. */
function loginSite(port: number, opts: { password: string; twoStep?: boolean }) {
  const posts: string[] = [];
  const srv = http.createServer((q, s) => {
    let b = ''; q.on('data', c => b += c); q.on('end', () => {
      const u = new URL(q.url!, 'http://x'); const f = new URLSearchParams(b);
      s.setHeader('content-type', 'text/html');
      const authed = /sid=ok/.test(q.headers.cookie ?? '');
      if (q.method === 'POST') posts.push(`${u.pathname} ${f.has('k') ? 'pw' : 'id'}`);
      if (u.pathname === '/login' && q.method === 'GET') return s.end(`<form method=post action=/do><input type=email name=e>${opts.twoStep ? '' : '<input type=password name=k>'}<button>${opts.twoStep ? 'Continue' : 'Log in'}</button></form>`);
      if (u.pathname === '/do' && opts.twoStep && !f.has('k')) return s.end(`<form method=post action=/do><input type=password name=k><button>Log in</button></form>`);
      if (u.pathname === '/do') {
        if (f.get('k') === opts.password) { s.writeHead(302, { location: '/dashboard', 'set-cookie': 'sid=ok; Path=/' }); return s.end(); }
        return s.end(`<p>Invalid email or password</p><form method=post action=/do><input type=email name=e><input type=password name=k><button>Log in</button></form>`);
      }
      if (!authed) { s.writeHead(302, { location: '/login' }); return s.end(); }
      s.end(`<h1>Dashboard</h1><a href="/settings">Settings</a>`);
    });
  });
  return { srv, posts, listen: () => new Promise<void>(r => srv.listen(port, '127.0.0.1', r)) };
}
const cfg = (port: number, password: string, extra: any = {}) => ({ url: `http://127.0.0.1:${port}/dashboard`, maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-r6',
  auth: { loginUrl: `http://127.0.0.1:${port}/login`, otp: 'none', identifier: 'qa@x.test', password, ...extra } } as any);

test('L1: wrong password -> run FAILS with a critical login finding, never "passed"; password typed only once', nonRoot, async () => {
  const site = loginSite(5931, { password: 'right-pw' }); await site.listen();
  try {
    const run = await executeRun(cfg(5931, 'WRONG-pw'), newRun());
    assert.equal(run.status, 'failed');
    assert.equal(run.auth?.loggedIn, false);
    assert.ok(run.findings.some(f => f.severity === 'critical' && /Login failed/.test(f.message)), JSON.stringify(run.findings));
    assert.equal(site.posts.filter(p => p.endsWith('pw')).length, 1, `password submitted ${JSON.stringify(site.posts)}`);
  } finally { site.srv.closeAllConnections(); site.srv.close(); }
});

test('L2: right password -> logged in, crawl starts behind the login', nonRoot, async () => {
  const site = loginSite(5932, { password: 'right-pw' }); await site.listen();
  try {
    const run = await executeRun(cfg(5932, 'right-pw'), newRun());
    assert.equal(run.auth?.loggedIn, true, JSON.stringify(run.findings));
    assert.equal(run.status, 'passed', JSON.stringify(run.findings));
    assert.ok(run.pagesVisited.some(p => p.endsWith('/dashboard')));
  } finally { site.srv.closeAllConnections(); site.srv.close(); }
});

test('L3: two-step login (identifier, then password screen) still works; wrong password there is also typed once', nonRoot, async () => {
  const ok = loginSite(5933, { password: 'right-pw', twoStep: true }); await ok.listen();
  const bad = loginSite(5934, { password: 'right-pw', twoStep: true }); await bad.listen();
  try {
    const r1 = await executeRun(cfg(5933, 'right-pw'), newRun());
    assert.equal(r1.auth?.loggedIn, true, JSON.stringify(r1.findings));
    const r2 = await executeRun(cfg(5934, 'WRONG'), newRun());
    assert.equal(r2.status, 'failed'); assert.equal(r2.auth?.loggedIn, false);
    assert.equal(bad.posts.filter(p => p.endsWith('pw')).length, 1, JSON.stringify(bad.posts));
  } finally { for (const x of [ok, bad]) { x.srv.closeAllConnections(); x.srv.close(); } }
});

test('L4: an invalid successUrl regex fails the login check instead of crashing the run', nonRoot, async () => {
  const site = loginSite(5935, { password: 'right-pw' }); await site.listen();
  try {
    const run = await executeRun(cfg(5935, 'right-pw', { successUrlPattern: '([' }), newRun());
    assert.notEqual(run.status, 'error', run.error);
    assert.equal(run.auth?.loggedIn, false);
  } finally { site.srv.closeAllConnections(); site.srv.close(); }
});

// ---------- API: site approval, deletion, retention, real client IP ----------
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { after } from 'node:test';
import { mkdtempSync, mkdirSync, existsSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import net from 'node:net';
import { parseTenantSites, siteApproved } from '../src/api/sites.js';
import { startEgressProxy } from '../src/net/egressProxy.js';

const KA = 'a1c3e5f7092b4d6f8a0c2e4f6b8d0a2c4e6f8b0d2a4c6e8f0b2d4a6c8e0f2b4d';
const KB = '7e9c1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b1d3f5a7c9e';
const procs: ChildProcess[] = [];
after(() => procs.forEach(p => { try { process.kill(-p.pid!, 'SIGKILL'); } catch {} }));
function server(port: number, env: Record<string, string> = {}) {
  const p = spawn('npx', ['tsx', 'src/api/server.ts'], { detached: true, env: { ...process.env, TESTPILOT_API_KEY: '', TP_RUNNER: 'inprocess', PORT: String(port), HOST: '127.0.0.1',
    TESTPILOT_API_KEYS: `acme=${KA},globex=${KB}`, ...env } });
  procs.push(p); let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
  return { exited: new Promise<number | null>(r => p.on('exit', c => r(c))), out: () => out };
}
async function up(port: number) {
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${port}/v1/runs`, { headers: { 'x-api-key': KA } }); return; } catch { await new Promise(r => setTimeout(r, 250)); } }
  throw new Error('server did not start');
}
const call = (port: number, key: string, method: string, path: string, body?: any, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });

test('A1: site list parsing: exact hosts, *.domain, rejects whole-internet / TLD wildcards and unknown tenants', () => {
  const s = parseTenantSites('acme=staging.acme.com|*.acme.dev, globex=QA.Globex.io.', new Set(['acme', 'globex']));
  assert.ok(siteApproved(s, 'acme', 'https://staging.acme.com:8443/x'));
  assert.ok(siteApproved(s, 'acme', 'https://a.b.acme.dev/'));
  assert.ok(!siteApproved(s, 'acme', 'https://acme.dev/'));            // *.x does not include x itself
  assert.ok(!siteApproved(s, 'acme', 'https://evilacme.dev/'));        // not a suffix trick
  assert.ok(!siteApproved(s, 'acme', 'https://staging.acme.com.evil.io/'));
  assert.ok(siteApproved(s, 'globex', 'https://qa.globex.io/'));
  assert.ok(!siteApproved(s, 'globex', 'https://staging.acme.com/'));  // tenants don't share approvals
  assert.ok(!siteApproved(s, 'acme', 'not a url'));
  for (const bad of ['acme=*', 'acme=*.com', 'acme=a b.com', 'nobody=x.com', 'acme'])
    assert.throws(() => parseTenantSites(bad, new Set(['acme'])), undefined, bad);
});

test('A2: active tests only on approved sites (403 otherwise); read-only always allowed; OTP replays skipped when not approved', async () => {
  const site = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('<h1>hi</h1>'); });
  await new Promise<void>(r => site.listen(5943, '127.0.0.1', r));
  const s = server(4931, { TESTPILOT_TENANT_SITES: 'acme=localhost', ALLOW_PRIVATE_TARGETS: '1', TP_OUT_ROOT: mkdtempSync(join(tmpdir(), 'tp-out-')) }); await up(4931);
  try {
    for (const f of ['aggressive', 'apiFuzz', 'formValidation', 'insecureTls']) {
      const r = await call(4931, KA, 'POST', '/v1/runs', { url: 'http://127.0.0.1:5943/', [f]: true });   // same machine, but NOT the approved host name
      assert.equal(r.status, 403, f); assert.equal((await r.json()).error, 'site_not_approved');
    }
    // never resolved: refused before any DNS lookup
    assert.equal((await call(4931, KA, 'POST', '/v1/runs', { url: 'https://no-such-host.invalid/', aggressive: true })).status, 403);
    assert.equal((await call(4931, KB, 'POST', '/v1/runs', { url: 'http://localhost:5943/', aggressive: true })).status, 403); // approved for acme, not globex
    assert.equal((await call(4931, KA, 'POST', '/v1/runs', { url: 'http://localhost:5943/', aggressive: true, auth: { loginUrl: 'http://127.0.0.1:5943/login' } })).status, 403); // login elsewhere
    const ok = await call(4931, KA, 'POST', '/v1/runs', { url: 'http://localhost:5943/', aggressive: true, maxPages: 1 });
    assert.equal(ok.status, 202, s.out()); assert.equal((await ok.json()).skipped, undefined);
    const ro = await call(4931, KB, 'POST', '/v1/runs', { url: 'http://127.0.0.1:5943/', maxPages: 1, auth: { loginUrl: 'http://127.0.0.1:5943/login', otp: 'none' } });
    assert.equal(ro.status, 202, s.out());
    assert.deepEqual((await ro.json()).skipped, ['otpSecurity']);
  } finally { site.closeAllConnections(); site.close(); }
});

test('A3: owner can delete a finished run (memory AND files); others get 404; running runs 409', async () => {
  const out = mkdtempSync(join(tmpdir(), 'tp-out-'));
  const site = http.createServer((q, s) => { setTimeout(() => { s.setHeader('content-type', 'text/html'); s.end('<h1>hi</h1>'); }, q.url === '/slow' ? 20000 : 0); });
  await new Promise<void>(r => site.listen(5941, '127.0.0.1', r));
  server(4932, { TP_OUT_ROOT: out, ALLOW_PRIVATE_TARGETS: '1' }); await up(4932);
  try {
    const { id } = await (await call(4932, KA, 'POST', '/v1/runs', { url: 'http://127.0.0.1:5941/', maxPages: 1 })).json();
    let st = ''; for (let i = 0; i < 120 && !['passed', 'failed', 'error'].includes(st); i++) { await new Promise(r => setTimeout(r, 500)); st = (await (await call(4932, KA, 'GET', `/v1/runs/${id}`)).json()).status; }
    assert.ok(['passed', 'failed'].includes(st), st);
    assert.ok(existsSync(join(out, id, 'report.md')), 'run files on disk');
    assert.equal((await call(4932, KB, 'DELETE', `/v1/runs/${id}`)).status, 404);       // other tenant
    assert.equal((await call(4932, KA, 'DELETE', `/v1/runs/${id}`)).status, 204);
    assert.ok(!existsSync(join(out, id)), 'files deleted');
    assert.equal((await call(4932, KA, 'GET', `/v1/runs/${id}`)).status, 404);
    const { id: id2 } = await (await call(4932, KA, 'POST', '/v1/runs', { url: 'http://127.0.0.1:5941/slow', maxPages: 1 })).json();
    // wait until it is really running (a fixed sleep raced with a busy machine), then deleting must be refused
    let s2: any = {}; for (let i = 0; i < 60 && s2.status !== 'running'; i++) { s2 = await (await call(4932, KA, 'GET', `/v1/runs/${id2}`)).json(); if (s2.status !== 'running') await new Promise(r => setTimeout(r, 250)); }
    assert.equal(s2.status, 'running', 'second run should be running: ' + JSON.stringify(s2).slice(0, 300));
    assert.equal((await call(4932, KA, 'DELETE', `/v1/runs/${id2}`)).status, 409);
    assert.equal((await call(4932, KA, 'DELETE', `/v1/runs/../../etc`)).status, 404);
  } finally { site.closeAllConnections(); site.close(); }
});

test('A4: retention: finished runs and leftover run folders from earlier processes are deleted after TP_RETENTION_HOURS', async () => {
  const out = mkdtempSync(join(tmpdir(), 'tp-out-'));
  const orphan = join(out, '11111111-2222-3333-4444-555555555555'); mkdirSync(orphan); writeFileSync(join(orphan, 'report.md'), 'x');
  const old = Date.now() / 1000 - 3600; utimesSync(orphan, old, old);
  const notRun = join(out, 'keep-me'); mkdirSync(notRun); utimesSync(notRun, old, old); // never touch non-run folders
  const site = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('<h1>hi</h1>'); });
  await new Promise<void>(r => site.listen(5942, '127.0.0.1', r));
  server(4933, { TP_OUT_ROOT: out, ALLOW_PRIVATE_TARGETS: '1', TP_RETENTION_HOURS: String(3 / 3600) }); await up(4933); // 3 seconds
  try {
    await new Promise(r => setTimeout(r, 1500));
    assert.ok(!existsSync(orphan), 'orphan run folder from an earlier process deleted');
    assert.ok(existsSync(notRun), 'non-run folder untouched');
    const { id } = await (await call(4933, KA, 'POST', '/v1/runs', { url: 'http://127.0.0.1:5942/', maxPages: 1 })).json();
    let gone = false;
    for (let i = 0; i < 120 && !gone; i++) { await new Promise(r => setTimeout(r, 500)); gone = (await call(4933, KA, 'GET', `/v1/runs/${id}`)).status === 404; }
    assert.ok(gone, 'run expired'); assert.ok(!existsSync(join(out, id)), 'its files deleted');
  } finally { site.closeAllConnections(); site.close(); }
});

test('A5: behind a load balancer (TP_TRUST_PROXY) each client has its own failure budget; without it X-Forwarded-For is ignored; "true" refused', async () => {
  const bad = (port: number, ip: string) => call(port, 'wrong', 'GET', '/v1/runs', undefined, { 'x-forwarded-for': ip }).then(r => r.status);
  server(4934, { TP_TRUST_PROXY: '1' }); await up(4934);
  for (let i = 0; i < 11; i++) await bad(4934, '203.0.113.7');
  assert.equal(await bad(4934, '203.0.113.7'), 429);
  assert.equal(await bad(4934, '198.51.100.9'), 401, 'another client behind the same LB is not blocked');
  server(4935, {}); await up(4935);
  for (let i = 0; i < 11; i++) await bad(4935, '203.0.113.' + i);   // spoofed XFF can't dodge the limit
  assert.equal(await bad(4935, '198.51.100.9'), 429);
  const t = server(4936, { TP_TRUST_PROXY: 'true' });
  assert.notEqual(await t.exited, 0); assert.match(t.out(), /TP_TRUST_PROXY=true/);
});

test('A6: --insecure-tls accepts a bad certificate ONLY on the site under test, never on other sites the page contacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-r6tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '1', '-subj', '/CN=selfsigned'], { cwd: dir, stdio: 'ignore' });
  const { readFileSync } = await import('node:fs');
  const opts = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
  const mk = (host: string, port: number) => new Promise<tls.Server>(r => { const s = tls.createServer(opts, c => { c.on('error', () => {}); c.once('data', () => c.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')); }); s.listen(port, host, () => r(s)); });
  const app = await mk('127.0.0.2', 6531), other = await mk('127.0.0.3', 6532);
  const tlsErrors: string[] = [];
  const p = await startEgressProxy({ allowPrivate: true }, () => {}, ['https://127.0.0.2:6531/'], () => null, { insecureTls: true, onTlsError: u => tlsErrors.push(u) });
  const get = (hp: string) => new Promise<string>(res => {
    const s = net.connect(p.port, '127.0.0.1', () => s.write(`CONNECT ${hp} HTTP/1.1\r\nProxy-Authorization: ${p.authHeader}\r\n\r\n`));
    s.on('error', () => res('socket error'));
    s.once('data', d => { if (!/ 200 /.test(String(d))) return res(String(d).split('\r\n')[0]);
      const t = tls.connect({ socket: s, rejectUnauthorized: false }, () => t.write(`GET / HTTP/1.1\r\nHost: ${hp}\r\nConnection: close\r\n\r\n`));
      let o = ''; t.on('data', x => o += x); t.on('error', () => res(o.split('\r\n')[0] || 'tls error')); t.on('close', () => res(o.split('\r\n')[0])); });
  });
  try {
    assert.match(await get('127.0.0.2:6531'), / 200 /, 'site under test with self-signed cert works');
    assert.doesNotMatch(await get('127.0.0.3:6532'), / 200 /, 'another site with a bad cert is refused');
    assert.ok(tlsErrors.some(u => u.includes('127.0.0.3')), JSON.stringify(tlsErrors));
  } finally { await p.close(); app.close(); other.close(); }
});
