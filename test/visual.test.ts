/** Phase 3 steps 2-3: stable screenshots (real Chrome) + pixel diff with limits. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { executeRun, newRun } from '../src/engine/run.js';
import { diffPng, pngSize } from '../src/visual/diff.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

let variant = 'base';
const site = () => http.createServer((q, s) => {
  s.setHeader('content-type', 'text/html');
  const box = variant === 'changed' && q.url === '/about' ? '<div style="width:24px;height:24px;background:red;margin:10px"></div>' : '';
  s.end(`<!doctype html><style>body{font-family:sans-serif} .spin{width:40px;height:40px;background:#08f;animation:r 1s linear infinite}@keyframes r{to{transform:rotate(360deg)}}</style>
    <h1>${q.url === '/about' ? 'About us' : 'Home'}</h1><p id="clock">${new Date().toISOString()}${Math.random()}</p><div class="spin"></div>${box}
    <input autofocus value="caret"><a href="/about">About</a>`);
});
async function capture(port: number, masks: string[]) {
  const run = await executeRun({ url: `http://127.0.0.1:${port}/`, maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-visual', visual: { masks } } as any, newRun());
  return { run, shots: new Map(run.visualShots!.map(s => [s.key, readFileSync(join('/tmp/tp-visual', run.id, s.file))])) };
}

test('same site twice -> no visual change (clock masked, animations/caret off); a planted 24px box -> found; unmasked clock -> found', nonRoot, async () => {
  const srv = site(); await new Promise<void>(r => srv.listen(6061, '127.0.0.1', r));
  try {
    variant = 'base';
    const a = await capture(6061, ['#clock']), b = await capture(6061, ['#clock']);
    assert.deepEqual([...a.shots.keys()].sort(), ['desktop /', 'desktop /about', 'mobile /', 'mobile /about']);
    for (const [k, png] of a.shots) assert.equal(diffPng(png, b.shots.get(k)!).status, 'unchanged', `flaky: ${k}`);
    variant = 'changed';
    const c = await capture(6061, ['#clock']);
    const st = Object.fromEntries([...a.shots].map(([k, png]) => [k, diffPng(png, c.shots.get(k)!).status]));
    assert.equal(st['desktop /about'] === 'changed' || st['desktop /about'] === 'size-changed', true, JSON.stringify(st));
    assert.equal(st['desktop /'], 'unchanged'); assert.equal(st['mobile /'], 'unchanged');
    variant = 'base';
    const d = await capture(6061, []), e = await capture(6061, []);
    assert.ok([...d.shots].some(([k, png]) => diffPng(png, e.shots.get(k)!).status !== 'unchanged'), 'without the mask the clock shows up as a change');
  } finally { srv.close(); }
});

test('diff engine: identical, changed, size change; hostile/oversized PNGs refused before decoding', () => {
  const mk = (w: number, h: number, paint?: (x: number, y: number) => boolean) => { const p = new PNG({ width: w, height: h }); for (let i = 0; i < w * h; i++) { const x = i % w, y = Math.floor(i / w); const r = paint?.(x, y); p.data.set(r ? [255, 0, 0, 255] : [255, 255, 255, 255], i * 4); } return PNG.sync.write(p); };
  const base = mk(200, 200);
  assert.equal(diffPng(base, mk(200, 200)).status, 'unchanged');
  const ch = diffPng(base, mk(200, 200, (x, y) => x > 50 && x < 70 && y > 50 && y < 70));
  assert.equal(ch.status, 'changed'); assert.ok(ch.diffPng && ch.ratio > 0.005);
  assert.equal(diffPng(base, mk(200, 260)).status, 'size-changed');
  const huge = Buffer.from(base); huge.writeUInt32BE(100_000, 16); huge.writeUInt32BE(100_000, 20);
  const t0 = Date.now(); assert.throws(() => pngSize(huge), /too large/); assert.throws(() => diffPng(huge, base), /too large/); assert.ok(Date.now() - t0 < 100);
  for (const bad of [Buffer.alloc(0), Buffer.from('not a png at all, really not'), Buffer.alloc(40)]) assert.throws(() => diffPng(bad, base), /not a PNG/);
});
