import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { executeRun, newRun } from '../src/engine/run.js';

const serve = (port: number, h: http.RequestListener) => new Promise<http.Server>(r => { const s = http.createServer(h); s.listen(port, '127.0.0.1', () => r(s)); });

test('redirect loop: reported once, clearly; pages after it are still tested normally', async () => {
  const s = await serve(6901, (q, r) => { if (q.url === '/l1') { r.writeHead(302, { location: '/l2' }); return r.end(); } if (q.url === '/l2') { r.writeHead(302, { location: '/l1' }); return r.end(); }
    r.writeHead(200, { 'content-type': 'text/html' }); r.end(`<!doctype html><html lang=en><title>x</title><h1>${q.url}</h1><a href="/l1">loop</a> <a href="/a">a</a> <a href="/b">b</a> <a href="/c">c</a>`); });
  try {
    const res = await executeRun({ url: 'http://127.0.0.1:6901/', maxPages: 6, allowPrivate: true, outputDir: '/tmp/tp-loop' } as any, newRun());
    const nav = res.findings.filter(f => f.type === 'http-error');
    assert.equal(nav.length, 1, JSON.stringify(nav.map(f => f.url + ' ' + f.message)));
    assert.match(nav[0].message, /^Redirect loop/); assert.ok(!/\u001b|Call log/.test(nav[0].message));
    for (const p of ['/a', '/b', '/c']) assert.ok(res.pagesVisited.includes('http://127.0.0.1:6901' + p));
  } finally { s.close(); }
});

import { executeApiRun } from '../src/api-testing/job.js';
import { invalidBodies } from '../src/api-testing/checks.js';
import { navMessage } from '../src/engine/explorer.js';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';

test('navMessage: no colour codes / call log; loops and timeouts in plain words', () => {
  assert.equal(navMessage(new Error('page.goto: net::ERR_TOO_MANY_REDIRECTS at x\nCall log:\n\u001b[2m - navigating')), 'Redirect loop: the page keeps redirecting and never loads (ERR_TOO_MANY_REDIRECTS).');
  assert.ok(!/\u001b|Call log/.test(navMessage(new Error('page.goto: boom \u001b[2mx\u001b[22m\nCall log:\n - a'))));
});

test('invalidBodies: missing required, below minimum, too long, wrong type', () => {
  const b = invalidBodies({ type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 3 }, price: { type: 'number', minimum: 0 } } }, { name: 'ab', price: 1 });
  const labels = b.map(x => x[0]).join(' | ');
  for (const w of ['"name" missing', 'below its minimum', 'longer than 3', 'wrong type']) assert.ok(labels.includes(w), labels);
});

const api = (port: number, h: (req: http.IncomingMessage, body: string) => [number, string]) => serve(port, (q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => { const [s, out] = h(q, b); r.writeHead(s, { 'content-type': 'application/json' }); r.end(out); }); });
const specFor = (port: number) => JSON.stringify({ openapi: '3.0.3', info: { title: 't', version: '1' }, servers: [{ url: `http://127.0.0.1:${port}` }], components: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } } }, security: [{ b: [] }],
  paths: { '/items': { get: { responses: { 200: { description: 'ok' } } }, post: { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 10 }, price: { type: 'number', minimum: 0 } } } } } }, responses: { 201: { description: 'c' } } } },
    '/items/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], delete: { responses: { 204: { description: 'd' } } } } } });
const job = (port: number, extra: any = {}) => executeApiRun({ kind: 'api', url: `http://127.0.0.1:${port}`, specText: specFor(port), identities: [{ name: 'u', kind: 'bearer', value: 'GOODTOKEN123' }], approvedHosts: [{ host: '127.0.0.1', includeSubdomains: false }], guard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] }, aggressive: true, allowDelete: true, ...extra } as any,
  { id: '00000000-0000-0000-0000-0000000000a1', findings: [], requests: [], pagesVisited: [], artifacts: [] } as any, mkdtempSync(join(tmpdir(), 'sf-')));

test('API: write endpoints are tested (bad JSON, invalid data, writes/deletes without login), secret values found, own test data cleaned up', async () => {
  let n = 0; const items = new Map<string, any>();
  const s = await api(6911, (q, b) => {
    const authed = q.headers.authorization === 'Bearer GOODTOKEN123';
    if (q.method === 'GET') return authed ? [200, JSON.stringify({ items: [...items.values()], dsn: 'postgres://admin:hunter2@db:5432/prod' })] : [401, '{}'];
    if (q.method === 'POST') { let j; try { j = JSON.parse(b); } catch { return [500, '{"e":"at /srv/app/x.js:1:2"}']; } const id = String(++n); items.set(id, j); return [201, JSON.stringify({ id, ...j })]; }
    if (q.method === 'DELETE') { items.delete(q.url!.split('/').pop()!); return [204, '']; }
    return [404, '{}'];
  });
  try {
    const r = await job(6911); const m = r.findings.map(f => f.message).join('\n');
    for (const want of [/accepted invalid data \(required field "name" missing\)/, /below its minimum/, /longer than 10/, /changes data WITHOUT logging in/, /deletes data WITHOUT logging in/, /connection string with a password/, /crashes \(500\) when "body" is a malformed JSON/])
      assert.match(m, want);
    assert.equal(items.size, 0, 'everything the run created was deleted again');
  } finally { s.close(); }
});

test('API: a run where no request reaches the API is an error, not a pass', async () => {
  const r = await job(6912, { guard: { allowPrivate: false } });
  assert.equal(r.status, 'error'); assert.match(String(r.error), /No request reached the API/);
});

test('web: session cookie without HttpOnly and an open redirect are reported', async () => {
  const s = await serve(6913, (q, r) => {
    const u = new URL(q.url!, 'http://x');
    if (u.pathname === '/go') { r.writeHead(302, { location: u.searchParams.get('next') ?? '/' }); return r.end(); }
    r.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'session_id=abc; Path=/' }); r.end('<!doctype html><html lang=en><title>t</title><a href="/go?next=/home">home</a>'); });
  try {
    const res = await executeRun({ url: 'http://127.0.0.1:6913/', maxPages: 1, allowPrivate: true, securityChecks: true, outputDir: '/tmp/tp-sf' } as any, newRun());
    const m = res.findings.map(f => f.message).join('\n');
    assert.match(m, /cookie "session_id" is missing HttpOnly/); assert.match(m, /Open redirect: \/go .* "next"/);
  } finally { s.close(); }
});
