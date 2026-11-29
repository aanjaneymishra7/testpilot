import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { globMatch, urlMatches } from '../src/engine/knowledge.js';
import { writeReport, md } from '../src/engine/report.js';
import { dedupeFindings, newRun } from '../src/engine/run.js';
import { explore } from '../src/engine/explorer.js';
import { startEgressProxy } from '../src/net/egressProxy.js';
import { launchBrowser } from '../src/engine/browser.js';

test('#11 glob: hostile pattern is instant (was 104 s)', () => {
  const t = Date.now();
  assert.equal(urlMatches('*a*a*a*a*a*a*a*a*a*a*a*b', 'https://x.io/' + 'a'.repeat(5000)), false);
  assert.ok(Date.now() - t < 200, `${Date.now() - t} ms`);
  assert.ok(globMatch('/users/*/edit', '/users/42/edit')); assert.ok(!globMatch('/users/*/edit', '/users/42/view'));
  assert.ok(urlMatches('/login', 'https://x.io/login/')); assert.ok(!urlMatches('/login', 'https://x.io/login/help'));
  assert.ok(urlMatches('/admin/*', 'https://x.io/admin/a/b')); assert.ok(globMatch('a.b', 'a.b')); assert.ok(!globMatch('a.b', 'axb'), 'dot is literal');
});

test('#18 report: hostile text from the target cannot inject links, images, HTML or break out of evidence', async () => {
  const r = newRun();
  r.pagesVisited.push('https://a.io/');
  r.findings.push({ type: 'console-error', severity: 'minor', url: 'https://a.io/x)](https://evil.io', message: 'Error ![x](https://evil.io/pixel.png) <img src=x onerror=alert(1)> [click](javascript:alert(1)) `code`\n# Fake heading',
    evidence: 'a\n~~~~\n<script>alert(1)</script>\n```\n![p](https://evil.io/p)', repro: ['Open [here](https://evil.io)'] });
  const f = await writeReport(r, '/tmp');
  const t = await readFile(f, 'utf8');
  assert.ok(!/!\[x\]\(https/.test(t), 'image injection'); assert.ok(!/\[click\]\(javascript/.test(t), 'link injection');
  assert.ok(!/<img|<script/.test(t.replace(/~~~~text[\s\S]*?\n~~~~\n/g, '')), 'raw HTML outside evidence block');
  assert.ok(!/\n# Fake heading/.test(t), 'newline injection');
  const ev = t.match(/~~~~text\n([\s\S]*?)\n~~~~/)![1];
  assert.ok(!ev.includes('~~~~'), 'cannot close the evidence fence early');
  assert.equal(md('a*b_c[d](e)'), 'a\\*b\\_c\\[d\\]\\(e\\)');
});

test('#24 dedupe keeps every location', () => {
  const f = dedupeFindings([
    { type: 'console-error', severity: 'minor', url: 'https://a.io/1', message: 'boom' },
    { type: 'console-error', severity: 'minor', url: 'https://a.io/2', message: 'boom' },
    { type: 'console-error', severity: 'minor', url: 'https://a.io/1', message: 'boom' },
  ]);
  assert.equal(f.length, 1); assert.deepEqual(f[0].locations, ['https://a.io/1', 'https://a.io/2']); assert.match(f[0].message, /x3/);
});

let srv: http.Server; const comments: string[] = [];
before(async () => {
  srv = http.createServer((q, s) => {
    let b = ''; q.on('data', c => b += c); q.on('end', () => {
      if (q.method === 'POST') { comments.push(new URLSearchParams(b).get('c') ?? ''); s.writeHead(303, { location: '/' }); return s.end(); }
      s.end(`<!doctype html><a href="/wall">wall</a>`);
    });
  });
  await new Promise<void>(r => srv.listen(5161, '127.0.0.2', r));
});
after(() => srv.close());

test('#22 stored XSS: payload saved earlier executes on another page -> critical finding', async () => {
  comments.length = 0; comments.push('"><img src=x onerror="window.__tpxss=1">'); // as if our form test stored it
  srv.removeAllListeners('request');
  srv.on('request', (q, s) => s.end(q.url === '/wall' ? `<!doctype html><div>${comments.join('')}</div>` : '<!doctype html><a href="/wall">wall</a>'));
  const run = newRun();
  await explore({ url: 'http://127.0.0.2:5161/', maxPages: 3, maxActionsPerPage: 0 }, run, { guard: { treatAsPublic: ['127.0.0.2'] } });
  assert.ok(run.findings.some(f => /Stored XSS/.test(f.message) && f.url.endsWith('/wall')), JSON.stringify(run.findings.map(f => f.message)));
});

test('#25 Chrome makes no background calls of its own (only the site we test)', async () => {
  const hosts = new Set<string>();
  const p = await startEgressProxy({ treatAsPublic: ['127.0.0.2'] }, u => hosts.add(new URL(u).hostname), ['http://127.0.0.2:5161']);
  const { browser } = await launchBrowser({ proxy: p.proxy });
  try {
    const pg = await browser.newPage(); await pg.goto('http://127.0.0.2:5161/'); await pg.waitForTimeout(4000);
    assert.deepEqual([...hosts], [], 'background hosts contacted: ' + [...hosts]);
  } finally { await browser.close(); await p.close(); }
});
