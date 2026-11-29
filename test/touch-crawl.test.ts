/** Phase 4 step 4: the touch crawl finds pages linked only from a mobile hamburger menu; it never taps links,
 *  submit buttons or destructive labels, and hamburger links still go through the dangerous-link filter. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { executeRun, newRun } from '../src/engine/run.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const hits: string[] = [];
const page = (body: string) => `<!doctype html><meta name="viewport" content="width=device-width"><style>
  #menu{display:none} #menu.open{display:block} .desk{display:block} @media (max-width:600px){.desk{display:none}}</style>${body}`;
const srv = () => http.createServer((q, s) => {
  hits.push(`${q.method} ${q.url}`); s.setHeader('content-type', 'text/html');
  if (q.method !== 'GET') return s.end('ok');
  if (q.url === '/') return s.end(page(`<h1>Home</h1><a class="desk" href="/about">About</a>
    <button class="hamburger" aria-label="Open menu" aria-expanded="false" onclick="document.getElementById('menu').classList.add('open');document.getElementById('menu').innerHTML='<a href=/mobile-only>Deals</a> <a href=/account/delete>Delete account</a>'">☰</button>
    <form method="post" action="/subscribe"><button type="submit" aria-expanded="false" class="menu-toggle" onclick="new Image().src='/beacon-s?'+Date.now();return false">Subscribe</button></form>
    <button aria-label="Delete menu" aria-expanded="false" onclick="fetch('/beacon-delete')">x</button>
    <nav id="menu"></nav>`));
  s.end(page(`<h1>${q.url}</h1>`));
});

test('touch crawl: hamburger-only page reached; form submit / destructive toggles not tapped; dangerous links skipped', nonRoot, async () => {
  const s = srv(); await new Promise<void>(r => s.listen(6073, '127.0.0.1', r));
  try {
    const base = { url: 'http://127.0.0.1:6073/', maxPages: 5, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-touch' };
    hits.length = 0;
    const run = await executeRun({ ...base, visual: { devices: [{ id: 'iphone-14' }] } } as any, newRun());
    assert.ok(run.pagesVisited.some(u => u.endsWith('/mobile-only')), JSON.stringify(run.pagesVisited));
    assert.ok(!run.pagesVisited.some(u => /delete/.test(u)), 'dangerous link from the menu not followed');
    assert.ok(!hits.some(h => /^POST|beacon/.test(h)), `forbidden tap or write: ${hits.filter(h => /^POST|beacon/.test(h))}`);
    assert.ok(!run.findings.some(f => /beacon/.test(f.message)), 'a forbidden toggle was tapped (its request was blocked by safe mode)');
    assert.ok(run.visualShots!.some(x => x.key === 'iphone-14-portrait /mobile-only'));
    const desk = await executeRun({ ...base, visual: {} } as any, newRun());
    assert.ok(!desk.pagesVisited.some(u => u.endsWith('/mobile-only')), 'desktop crawl alone cannot see it (the test is meaningful)');
  } finally { s.close(); }
});
