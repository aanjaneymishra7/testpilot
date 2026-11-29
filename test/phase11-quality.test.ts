/** Phase 11: quality checks (performance, SEO, content, security basics). Local fixture site only. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { executeRun, newRun } from '../src/engine/run.js';
import { checkHeaders, checkMixedContent, perfRegressions } from '../src/engine/quality.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('rules: headers, mixed content, perf regressions', () => {
  const h = checkHeaders('https://s.test/', {}).map(f => f.message);
  assert.ok(h.some(m => /Content-Security-Policy/.test(m)) && h.some(m => /Strict-Transport/.test(m)) && h.some(m => /framed/.test(m)));
  assert.deepEqual(checkHeaders('https://s.test/', { 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'strict-transport-security': 'max-age=1', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }), []);
  assert.equal(checkMixedContent('https://s.test/', ['https://cdn/x.js', 'http://cdn/y.js'])[0].severity, 'major');
  assert.deepEqual(checkMixedContent('http://s.test/', ['http://cdn/y.js']), [], 'only https pages');
  const r = perfRegressions([{ url: 'u', lcp: 3000, cls: 0.3, ttfb: 1, load: 1, bytes: 1 }], [{ url: 'u', lcp: 1500, cls: 0.05, ttfb: 1, load: 1, bytes: 1 }]);
  assert.equal(r.length, 2);
  assert.deepEqual(perfRegressions([{ url: 'u', lcp: 1100, cls: 0, ttfb: 1, load: 1, bytes: 1 }], [{ url: 'u', lcp: 1000, cls: 0, ttfb: 1, load: 1, bytes: 1 }]), []);
});

const PAGES: Record<string, string> = {
  '/': `<!doctype html><html lang="en"><head><title>Shop</title><meta name="robots" content="noindex"><link rel="canonical" href="https://other.example/"><script>window.jQuery = { fn: { jquery: '1.12.4' } };</script></head>
    <body><h1>A</h1><h1>B</h1><p>Hello {{ user.name }}, you have undefined items. Lorem ipsum dolor sit amet. CafÃ© the the menu.</p><a href="/two">two</a></body></html>`,
  '/two': `<!doctype html><html lang="en"><head><title>Shop</title><meta name="description" content="x"></head><body><p>Clean page with normal text only.</p></body></html>`,
  '/robots.txt': 'User-agent: *\nDisallow: /\n',
  '/.env': 'DB_PASSWORD=hunter2\nAPI_KEY=abc\n',
  '/.git/HEAD': 'ref: refs/heads/main\n',
};
const site = (spaFallback: boolean) => http.createServer((q, s) => {
  const p = (q.url ?? '/').split('?')[0];
  if (PAGES[p] !== undefined && !(spaFallback && p.startsWith('/.'))) { s.setHeader('content-type', p.endsWith('.txt') || p.startsWith('/.') ? 'text/plain' : 'text/html'); s.end(PAGES[p]); return; }
  if (spaFallback) { s.setHeader('content-type', 'text/html'); s.end('<!doctype html><title>App</title>\nDB_PASSWORD=not really\nref: refs/heads/x\n<p>app shell</p>'); return; }
  s.statusCode = 404; s.end('nope');
});
const run = (port: number) => executeRun({ url: `http://127.0.0.1:${port}/`, maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-p11', a11y: undefined,
  performance: true, seo: true, contentChecks: true, securityChecks: true } as any, newRun(), {});

test('a site with planted problems: every check reports, nothing is written', nonRoot, async () => {
  const s = site(false); await new Promise<void>(r => s.listen(6801, '127.0.0.1', r));
  try {
    const r = await run(6801); const m = (t: string) => r.findings.filter(f => f.type === t).map(f => `${f.severity}: ${f.message}`);
    const seo = m('seo').join('\n'), content = m('content').join('\n'), sec = m('security').join('\n');
    for (const re of [/major: The page tells search engines not to index/, /canonical link points to another site/, /2 <h1> headings/, /no meta description/, /Same title as \//, /robots.txt blocks all search engines/, /No valid sitemap/]) assert.match(seo, re);
    for (const re of [/major: A template placeholder/, /major: A programming value/, /Placeholder text \(lorem ipsum\)/, /Broken characters \(wrong text encoding\)/, /doubled word/]) assert.match(content, re);
    for (const re of [/critical: Anyone can download an \.env file/, /critical: Anyone can download the \.git folder/, /major: jQuery 1\.12\.4 has known security problems/, /No Content-Security-Policy/]) assert.match(sec, re);
    assert.equal((sec.match(/\.git folder/g) ?? []).length, 1, '.git reported once'); assert.equal((sec.match(/jQuery/g) ?? []).length, 1, 'library reported once');
    assert.ok(!content.includes('/two') && !m('content').some(x => x.includes('Clean page')), 'clean page: no content findings');
    assert.ok(Array.isArray(r.perf) && r.perf.length === 2 && r.perf.every(p => typeof p.lcp === 'number'), JSON.stringify(r.perf));
    assert.ok(!JSON.stringify(r.findings).includes('hunter2'), 'the exposed file content is never copied into findings');
  } finally { s.close(); }
});

test('no false alarms: an app that answers HTML for every path has no "exposed files"', nonRoot, async () => {
  const s = site(true); await new Promise<void>(r => s.listen(6802, '127.0.0.1', r));
  try { const r = await run(6802); assert.ok(!r.findings.some(f => /Anyone can download/.test(f.message)), r.findings.filter(f => f.type === 'security').map(f => f.message).join('\n')); }
  finally { s.close(); }
});

test('quality checks are off by default', nonRoot, async () => {
  const s = site(false); await new Promise<void>(r => s.listen(6803, '127.0.0.1', r));
  try { const r = await executeRun({ url: 'http://127.0.0.1:6803/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-p11' } as any, newRun(), {});
    assert.ok(!r.findings.some(f => ['seo', 'content', 'security', 'performance'].includes(f.type))); assert.equal(r.perf, undefined); }
  finally { s.close(); }
});
