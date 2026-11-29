/** Regression tests for the third review (T1-T6) and my X1-X6 resource-type bypasses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { executeRun, newRun } from '../src/engine/run.js';
import { urlLooksDangerous } from '../src/engine/safety.js';

const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const PUB = { guard: { treatAsPublic: ['127.0.0.2'] } };

/** Server that records every request and WebSocket frame. */
function recorder(port: number, html: string, extra?: (q: http.IncomingMessage, s: http.ServerResponse) => boolean) {
  const hits: string[] = [];
  const srv = http.createServer((q, s) => {
    hits.push(`${q.method} ${q.url}`);
    if (extra?.(q, s)) return;
    if (q.url === '/') { s.setHeader('content-type', 'text/html'); return s.end(html); }
    s.setHeader('content-type', 'application/javascript'); s.end('');
  });
  srv.on('upgrade', (req, sock) => {
    hits.push(`WS ${req.url}`); sock.on('error', () => {});
    const a = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${a}\r\n\r\n`);
    sock.on('data', () => hits.push('WS-FRAME'));
  });
  return new Promise<{ hits: string[]; close: () => void }>(r => srv.listen(port, '127.0.0.2', () => r({ hits, close: () => { srv.closeAllConnections(); srv.close(); } })));
}

test('T1/T2: SharedWorker writes and WebSockets inside workers never reach the server in safe mode', nonRoot, async () => {
  const worker = (code: string) => `URL.createObjectURL(new Blob([${JSON.stringify(code)}],{type:'text/javascript'}))`;
  const t = await recorder(6311, `<!doctype html><script>
    try { new SharedWorker(${worker("fetch('/api/items/3',{method:'DELETE'})")}); } catch (e) {}
    try { new Worker(${worker("const w=new WebSocket('ws://'+location.host+'/socket'); w.onopen=()=>w.send('{\"op\":\"delete\",\"id\":2}')")}); } catch (e) {}
  </script>`.replace(/location\.host/g, "'127.0.0.2:6311'"));
  try {
    await executeRun({ url: 'http://127.0.0.2:6311/', maxPages: 1, maxActionsPerPage: 0, outputDir: '/tmp/tp-r3' } as any, newRun(), PUB);
    await new Promise(r => setTimeout(r, 800));
    assert.deepEqual(t.hits.filter(h => !/^GET \/(\?|$)|favicon/.test(h)), [], t.hits.join(' | '));
  } finally { t.close(); }
});

test('X1-X6/T3/T4: write-like GETs via script, stylesheet, media, import(), font, odd override header: nothing reaches the server', nonRoot, async () => {
  const site = spawn('node', ['test/fixtures-resource-site.mjs'], { env: { ...process.env, PORT: '6312' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; site.stdout.on('data', d => out += d);
  await new Promise(r => setTimeout(r, 600));
  await executeRun({ url: 'http://127.0.0.1:6312/', maxPages: 2, maxActionsPerPage: 10, allowPrivate: true, outputDir: '/tmp/tp-r3', knowledgeDir: '/x' } as any, newRun());
  site.kill('SIGTERM'); await new Promise(r => site.on('exit', r));
  assert.match(out, /WRITES \[\]/, out);
});

test('T5: a redirect hop to a write-like URL is stopped at the proxy (plain HTTP) and the run says so', nonRoot, async () => {
  const t = await recorder(6313, `<!doctype html><a href="/go/7">open</a>`, (q, s) => {
    if (q.url === '/go/7') { s.writeHead(302, { location: '/api/items/7/delete?confirm=1' }); s.end(); return true; }
    return false;
  });
  try {
    const run = await executeRun({ url: 'http://127.0.0.2:6313/', maxPages: 3, maxActionsPerPage: 0, outputDir: '/tmp/tp-r3' } as any, newRun(), PUB);
    assert.ok(!t.hits.some(h => /delete/.test(h)), t.hits.join(' | '));
    assert.ok(run.findings.some(f => /at proxy/.test(f.message) && /delete/.test(f.url)), JSON.stringify(run.findings.map(f => f.message)));
  } finally { t.close(); }
});

test('T4: any method-override header/param name counts', () => {
  for (const h of [{ 'x-method': 'PUT' }, { 'x-http-method': 'DELETE' }, { 'x-method-override': 'PATCH' }, { 'x-http-method-override': 'POST' }, { 'http-method': 'delete' }])
    assert.ok(urlLooksDangerous('https://a.io/api/items/15', h), JSON.stringify(h));
  for (const u of ['https://a.io/x?_method=PUT', 'https://a.io/x?httpMethod=delete', 'https://a.io/x?verb=POST']) assert.ok(urlLooksDangerous(u), u);
  assert.ok(!urlLooksDangerous('https://a.io/api/items/15', { 'x-method': 'GET' }));
  assert.ok(!urlLooksDangerous('https://a.io/api/items/15?method=card'.replace('card', 'GET')));
});
