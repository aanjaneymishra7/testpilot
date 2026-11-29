import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { startEgressProxy } from '../src/net/egressProxy.js';
import { explore } from '../src/engine/explorer.js';
import { newRun } from '../src/engine/run.js';

let hits: string[] = [];
const internal = http.createServer((req, res) => { hits.push(req.url!); res.end('SECRET'); });
internal.on('upgrade', (req, sock) => { hits.push('WS ' + req.url); sock.destroy(); });
// two attacker-controlled "public" hosts: 127.0.0.2 and 127.0.0.3 -> chain ends on internal
const pubA = http.createServer((req, res) => {
  if (req.url === '/chain') { res.writeHead(302, { location: 'http://127.0.0.3:5099/hop2' }); return res.end(); }
  res.end(`<!doctype html><a href="/chain">chain</a><script>try{new WebSocket('ws://127.0.0.1:9126/ws')}catch(e){}</script>`);
});
const pubB = http.createServer((req, res) => { res.writeHead(307, { location: 'http://127.0.0.1:9126/final-secret' }); res.end(); });
const PUBLIC = ['127.0.0.2', '127.0.0.3'];
before(async () => {
  await new Promise<void>(r => internal.listen(9126, '127.0.0.1', r));
  await new Promise<void>(r => pubA.listen(5098, '127.0.0.2', r));
  await new Promise<void>(r => pubB.listen(5099, '127.0.0.3', r));
});
after(() => { internal.close(); pubA.close(); pubB.close(); });

test('multi-hop redirect chain public -> public -> internal is stopped at the last hop; WebSocket blocked', async () => {
  hits = [];
  const run = newRun();
  await explore({ url: 'http://127.0.0.2:5098/', maxPages: 5, maxActionsPerPage: 0 }, run, { guard: { treatAsPublic: PUBLIC } });
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(hits, []);
  // The chain must be stopped before the internal server (at hop2 by the per-host port rule, or at the final hop by the URL guard),
  // and the WebSocket to the internal server must be stopped too (safe mode closes all WebSockets before they connect).
  assert.ok(run.findings.some(f => /blocked by URL guard/.test(f.message) && /127\.0\.0\.(1:9126|3:5099)/.test(f.url)), JSON.stringify(run.findings.map(f => f.url)));
  assert.ok(run.findings.some(f => /WebSocket/i.test(f.message) && /9126/.test(f.url)), 'WebSocket to the internal server blocked');
});

const withAuth = (raw: string, auth: string) => raw.replace('\r\n', `\r\nProxy-Authorization: ${auth}\r\n`);
function proxyReq(port: number, raw: string) {
  return new Promise<string>(resolve => {
    const s = net.connect(port, '127.0.0.1', () => s.write(raw));
    let out = ''; s.on('data', d => { out += d; }); s.on('close', () => resolve(out)); s.on('error', () => resolve(out));
    setTimeout(() => { s.destroy(); resolve(out); }, 1500);
  });
}

test('proxy directly: CONNECT and absolute-URL requests to internal targets get 403', async () => {
  hits = [];
  const blocked: string[] = [];
  const p = await startEgressProxy({}, u => blocked.push(u));
  try {
    for (const raw of [
      'CONNECT 127.0.0.1:9126 HTTP/1.1\r\nHost: 127.0.0.1:9126\r\n\r\n',
      'CONNECT [::1]:9126 HTTP/1.1\r\nHost: [::1]:9126\r\n\r\n',
      'CONNECT 169.254.169.254:80 HTTP/1.1\r\n\r\n',
      'CONNECT localhost:9126 HTTP/1.1\r\n\r\n',
      'GET http://127.0.0.1:9126/x HTTP/1.1\r\nHost: 127.0.0.1:9126\r\n\r\n',
      'GET http://2130706433:9126/x HTTP/1.1\r\nHost: x\r\n\r\n',
      'GET /relative-no-host HTTP/1.1\r\nHost: 127.0.0.1:9126\r\n\r\n',
    ]) {
      const out = await proxyReq(p.port, withAuth(raw, p.authHeader));
      assert.match(out, /^HTTP\/1\.1 (403|400)/, raw.split('\r\n')[0] + ' -> ' + out.slice(0, 40));
    }
    assert.deepEqual(hits, []);
  } finally { await p.close(); }
});

test('DNS rebinding: proxy connects to the IP it validated, not a second lookup', async () => {
  hits = [];
  let n = 0;
  // first lookup says "public 127.0.0.2", any later lookup would say 127.0.0.1 (internal)
  const lookupFn = async () => (n++ === 0 ? ['127.0.0.2'] : ['127.0.0.1']);
  const p = await startEgressProxy({ lookupFn, treatAsPublic: ['127.0.0.2'] }, () => {}, ['http://rebind.example:5098']);
  try {
    const out = await proxyReq(p.port, withAuth('GET http://rebind.example:5098/ HTTP/1.1\r\nHost: rebind.example:5098\r\n\r\n', p.authHeader));
    assert.match(out, /^HTTP\/1\.1 200/);
    assert.equal(n, 1, 'only one DNS lookup per request');
    assert.deepEqual(hits, []);
  } finally { await p.close(); }
});

test('proxy refuses callers without this run\'s password (407), incl. a wrong password', async () => {
  const p = await startEgressProxy({ treatAsPublic: ['127.0.0.2'] }, () => {}, ['http://127.0.0.2:5098']);
  try {
    for (const auth of [undefined, 'Basic ' + Buffer.from('tp:wrong').toString('base64'), p.authHeader + 'x']) {
      for (const raw of ['GET http://127.0.0.2:5098/ HTTP/1.1\r\nHost: x\r\n\r\n', 'CONNECT 127.0.0.2:5098 HTTP/1.1\r\n\r\n']) {
        const out = await proxyReq(p.port, auth ? withAuth(raw, auth) : raw);
        assert.match(out, /^HTTP\/1\.1 407/, `${auth} ${raw.slice(0, 20)}`);
      }
    }
    assert.match(await proxyReq(p.port, withAuth('GET http://127.0.0.2:5098/ HTTP/1.1\r\nHost: 127.0.0.2:5098\r\n\r\n', p.authHeader)), /^HTTP\/1\.1 200/);
    // a Host header for a different site than the (checked) URL is refused: no reaching other virtual hosts on that IP
    assert.match(await proxyReq(p.port, withAuth('GET http://127.0.0.2:5098/ HTTP/1.1\r\nHost: internal.corp\r\n\r\n', p.authHeader)), /^HTTP\/1\.1 421/);
  } finally { await p.close(); }
});

test('proxy only allows ports 80/443 + the app\'s own host:port (not that port on other hosts)', async () => {
  const ssh = net.createServer(s => { s.write('SSH-2.0-x\r\n'); s.end(); });
  await new Promise<void>(r => ssh.listen(2223, '127.0.0.2', r));
  const p = await startEgressProxy({ treatAsPublic: ['127.0.0.2'] }, () => {}, ['http://127.0.0.2:5098']);
  try {
    assert.match(await proxyReq(p.port, withAuth('CONNECT 127.0.0.2:2223 HTTP/1.1\r\n\r\n', p.authHeader)), /^HTTP\/1\.1 403/);
    assert.match(await proxyReq(p.port, withAuth('GET http://127.0.0.2:2223/ HTTP/1.1\r\nHost: x\r\n\r\n', p.authHeader)), /^HTTP\/1\.1 403/);
    assert.match(await proxyReq(p.port, withAuth('CONNECT 127.0.0.2:5098 HTTP/1.1\r\n\r\n', p.authHeader)), /^HTTP\/1\.1 200/);
    const other = net.createServer(s => s.end('OTHER'));
    await new Promise<void>(r => other.listen(5098, '127.0.0.3', r));
    const p2 = await startEgressProxy({ treatAsPublic: ['127.0.0.2', '127.0.0.3'] }, () => {}, ['http://127.0.0.2:5098']);
    try { assert.match(await proxyReq(p2.port, withAuth('CONNECT 127.0.0.3:5098 HTTP/1.1\r\n\r\n', p2.authHeader)), /^HTTP\/1\.1 403/, 'app port on an unrelated host'); }
    finally { await p2.close(); other.close(); }
  } finally { await p.close(); ssh.close(); }
});
