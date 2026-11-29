/** Round 19 fixes: viewport/device name collision; a hanging page can't stall the mobile checks. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { cleanViewports } from '../src/visual/capture.js';
import { executeRun, newRun } from '../src/engine/run.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('round 19: a viewport named like a device target is refused (no shared screenshot key/file)', () => {
  const v = cleanViewports([{ name: 'pixel-8-portrait', width: 412, height: 915 }, { name: 'ipad-landscape', width: 1180, height: 820 }, { name: 'pixel-8', width: 412, height: 915 }, { name: 'tablet', width: 800, height: 1000 }]);
  assert.deepEqual(v.map(x => x.name), ['pixel-8', 'tablet']);
});

test('round 19: a page whose script hangs after load cannot stall the run; the next page is still checked', nonRoot, async () => {
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/html');
    s.end(q.url === '/' ? `<!doctype html><a href="/next">n</a><script>if (matchMedia('(pointer: coarse)').matches) setTimeout(() => { for (;;) {} }, 300)</script>` : `<!doctype html><h1>next</h1>`); });
  await new Promise<void>(r => srv.listen(6074, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    const run = await executeRun({ url: 'http://127.0.0.1:6074/', maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-hang', maxRunMs: 150_000, visual: { viewports: [{ name: 'desktop', width: 1280, height: 800 }], devices: [{ id: 'pixel-8' }] } } as any, newRun());
    const ms = Date.now() - t0;
    assert.ok(ms < 120_000, `took ${ms}ms`);
    assert.ok(!run.findings.some(f => /time limit/.test(f.message)), 'run finished on its own: ' + JSON.stringify(run.findings.map(f => f.message)));
    assert.ok(run.findings.some(f => /\[pixel-8-portrait\] No <meta/.test(f.message) && f.url.endsWith('/next')), 'next page still checked: ' + JSON.stringify(run.findings.map(f => [f.url, f.message])));
  } finally { srv.close(); }
});
