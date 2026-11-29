/** Phase 4 step 2: device-emulated screenshots (real Chrome). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import { readFileSync } from 'node:fs'; import { join } from 'node:path';
import { PNG } from 'pngjs';
import { executeRun, newRun } from '../src/engine/run.js';
import { diffPng } from '../src/visual/diff.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

let variant = 'base'; const seen: { ua: string; cookie: string; method: string; url: string }[] = [];
const site = () => http.createServer((q, s) => {
  seen.push({ ua: String(q.headers['user-agent']), cookie: String(q.headers.cookie ?? ''), method: q.method!, url: q.url! });
  if (q.method !== 'GET') { s.end('ok'); return; }
  s.setHeader('content-type', 'text/html'); if (!/iPhone|iPad/.test(String(q.headers['user-agent']))) s.setHeader('set-cookie', 'sid=abc123; Path=/');   // only the desktop crawl logs in
  const mobileOnly = variant === 'mobile-change' ? '@media (max-width:500px){h1{background:red}}' : '';
  s.end(`<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0;font-family:sans-serif}${mobileOnly}</style>
    <h1>${q.url}</h1><p id="dpr"></p><a href="/about">About</a>
    <script>fetch('/track', { method: 'POST', body: 'x' }).catch(() => {});</script>`);
});
async function capture(port: number) {
  const run = await executeRun({ url: `http://127.0.0.1:${port}/`, maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-dev',
    visual: { viewports: [{ name: 'desktop', width: 1280, height: 800 }], devices: [{ id: 'iphone-se', orientations: ['portrait', 'landscape'] }, { id: 'ipad' }] } } as any, newRun());
  return { run, shots: new Map(run.visualShots!.map(s => [s.key, readFileSync(join('/tmp/tp-dev', run.id, s.file))])) };
}

test('devices: emulated shots per device/orientation, mobile UA + session cookie carried, writes blocked, change only on mobile found only there', nonRoot, async () => {
  const srv = site(); await new Promise<void>(r => srv.listen(6071, '127.0.0.1', r));
  try {
    variant = 'base'; seen.length = 0;
    const a = await capture(6071);
    assert.deepEqual([...a.shots.keys()].sort(), ['desktop /', 'desktop /about', 'ipad-portrait /', 'ipad-portrait /about', 'iphone-se-landscape /', 'iphone-se-landscape /about', 'iphone-se-portrait /', 'iphone-se-portrait /about']);
    const w = (k: string) => PNG.sync.read(a.shots.get(k)!).width;
    assert.deepEqual([w('iphone-se-portrait /'), w('iphone-se-landscape /'), w('ipad-portrait /')], [375, 667, 820], 'CSS-pixel sizes per device/orientation');
    assert.ok(seen.some(r => /iPhone/.test(r.ua) && /sid=abc123/.test(r.cookie)), 'device page used the mobile UA and the crawl session');
    assert.equal(seen.filter(r => r.method !== 'GET').length, 0, 'POSTs from device pages are blocked (safe mode)');
    const b = await capture(6071);
    for (const [k, png] of a.shots) assert.equal(diffPng(png, b.shots.get(k)!).status, 'unchanged', `flaky: ${k}`);
    variant = 'mobile-change';
    const c = await capture(6071);
    const st = Object.fromEntries([...a.shots].map(([k, png]) => [k, diffPng(png, c.shots.get(k)!).status]));
    assert.equal(st['desktop /'], 'unchanged'); assert.equal(st['ipad-portrait /'], 'unchanged'); assert.equal(st['iphone-se-landscape /'], 'unchanged');
    assert.notEqual(st['iphone-se-portrait /'], 'unchanged', JSON.stringify(st));
  } finally { srv.close(); variant = 'base'; }
});
