/** Phase 7 step 1: axe-core audit — planted issues found, clean page passes, a hostile page can't fake a pass. (Real Chrome.) */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { launchBrowser } from '../src/engine/browser.js';
import { auditPage, axeScript, cleanA11yConfig } from '../src/a11y/audit.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const CLEAN = `<!doctype html><html lang="en"><head><title>Shop</title></head><body><header><nav><a href="/a">About us</a></nav></header>
  <main><h1>Welcome</h1><img src="data:," alt="Logo"><form><label for="e">Email</label><input id="e" type="email"><button>Send</button></form></main></body></html>`;
const issues: Record<string, [string, string]> = {
  'color-contrast': ['<p style="color:#bbb;background:#fff">Low contrast text here</p>', 'major'],
  'image-alt': ['<img src="data:,">', 'major'],
  'label': ['<input type="text">', 'major'],
  'aria-allowed-attr': ['<div role="button" aria-checked="true" tabindex="0">x</div>', 'major'],
  'html-has-lang': ['', 'major'],
  'link-name': ['<a href="/x"></a>', 'major'],
};
const page = (extra: string, lang = true) => CLEAN.replace('<html lang="en">', lang ? '<html lang="en">' : '<html>').replace('</main>', extra + '</main>');

test('a11y: bundled axe is integrity-checked; config is cleaned', () => {
  assert.ok(axeScript().length > 100_000);
  assert.deepEqual(cleanA11yConfig({ level: 'X', ignoreRules: ['color-contrast', 'bad rule!', 7], ignoreSelectors: ['.ad', 'a{}', 'x'.repeat(300)] }), { level: 'AA', ignoreRules: ['color-contrast'], ignoreSelectors: ['.ad'] });
});

test('a11y: clean page passes; each planted issue is found with its WCAG rule; ignore options work', nonRoot, async () => {
  const { browser } = await launchBrowser();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(CLEAN);
    assert.deepEqual((await auditPage(p, {})).map(f => f.message), [], 'clean page');
    for (const [rule, [html, sev]] of Object.entries(issues)) {
      await p.setContent(page(html, rule !== 'html-has-lang'));
      const fs = await auditPage(p, {});
      const f = fs.find(x => (x.evidence as any).rule === rule);
      assert.ok(f, `${rule}: ${JSON.stringify(fs.map(x => x.message))}`);
      assert.equal(f!.severity, sev, rule); assert.equal(f!.type, 'a11y'); assert.equal((f!.evidence as any).isolated, true);
      assert.ok((f!.evidence as any).wcag.length, rule + ' has WCAG tags');
    }
    await p.setContent(page(issues['image-alt'][0] + '<div class="ad"><input type="text"></div>'));
    const msgs = (await auditPage(p, { ignoreRules: ['image-alt'], ignoreSelectors: ['.ad'] })).map(f => f.message);
    assert.deepEqual(msgs, [], 'ignored rule + ignored area');
    await p.setContent(page(issues['color-contrast'][0]));
    assert.match((await auditPage(p, {}, '[pixel-8-portrait] '))[0].message, /^\[pixel-8-portrait\] \[color-contrast\]/);
  } finally { await browser.close(); }
});

test('a11y: a hostile page cannot fake a pass (isolated world); a hanging page gives "incomplete"', nonRoot, async () => {
  const { browser } = await launchBrowser();
  try {
    const p = await (await browser.newContext()).newPage();
    // tries to pre-empt axe, neuter Array/Promise/querySelectorAll in the page's world
    await p.setContent(page(issues['image-alt'][0] + `<script>
      window.axe = { run: async () => ({ violations: [] }) };
      Array.prototype.filter = function () { return []; }; Array.prototype.map = function () { return []; };
      Element.prototype.querySelectorAll = function () { return []; }; Document.prototype.querySelectorAll = function () { return []; };
      window.Promise = function () {}; </script>`));
    const fs = await auditPage(p, {});
    assert.ok(fs.some(f => (f.evidence as any).rule === 'image-alt'), 'still found: ' + JSON.stringify(fs.map(f => f.message)));
    await p.setContent(page('<script>setTimeout(() => { for (;;) {} }, 50)</script>'));
    await new Promise(r => setTimeout(r, 300));
    const t0 = Date.now(); const hung = await auditPage(p, {});
    assert.ok(Date.now() - t0 < 30_000);
    assert.equal(hung.length, 1); assert.match(hung[0].message, /audit incomplete/);
  } finally { await browser.close(); }
});

test('a11y: runs on every crawled page when enabled; off by default', nonRoot, async () => {
  const http = await import('node:http'); const { executeRun, newRun } = await import('../src/engine/run.js');
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(q.url === '/' ? page('<a href="/b">Next</a>') : page('<img src="data:,">')); });
  await new Promise<void>(r => srv.listen(6078, '127.0.0.1', r));
  try {
    const base = { url: 'http://127.0.0.1:6078/', maxPages: 2, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-a11y' };
    const on = await executeRun({ ...base, a11y: {} } as any, newRun());
    const a = on.findings.filter(f => f.type === 'a11y');
    assert.equal(on.pagesVisited.length, 2);
    assert.deepEqual(a.map(f => [new URL(f.url).pathname === '/', (f.evidence as any).rule]), [[false, 'image-alt']], 'the second page has the issue, the clean home page none: ' + JSON.stringify(a.map(f => [f.url, f.message])));
    assert.equal(on.status, 'failed', 'a serious a11y issue fails the run like other major findings');
    const off = await executeRun(base as any, newRun());
    assert.ok(!off.findings.some(f => f.type === 'a11y'));
  } finally { srv.close(); }
});

test('a11y (Phase 7 step 3): audited on each device too, tagged by device; keyboard walk only on desktop', nonRoot, async () => {
  const http = await import('node:http'); const { executeRun, newRun } = await import('../src/engine/run.js');
  const srv = http.createServer((_q, s) => { s.setHeader('content-type', 'text/html'); s.end(page('<img src="data:,">', true).replace('<head>', '<head><meta name="viewport" content="width=device-width">')); });
  await new Promise<void>(r => srv.listen(6079, '127.0.0.1', r));
  try {
    const run = await executeRun({ url: 'http://127.0.0.1:6079/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-a11y2', a11y: {},
      visual: { viewports: [{ name: 'desktop', width: 1280, height: 800 }], devices: [{ id: 'iphone-se' }, { id: 'pixel-8', orientations: ['landscape'] }] } } as any, newRun());
    const alt = run.findings.filter(f => (f.evidence as any)?.rule === 'image-alt').map(f => f.message.replace(/ Images.*/, ''));
    assert.deepEqual(alt.sort(), ['[image-alt]', '[iphone-se-portrait] [image-alt]', '[pixel-8-landscape] [image-alt]'].sort(), JSON.stringify(alt));
    assert.ok(!run.findings.some(f => /^\[(iphone|pixel)[^\]]*\] \[(focus-visible|keyboard-)/.test(f.message)), 'no keyboard walk on touch devices');
  } finally { srv.close(); }
});

test('round 23: issues inside iframes are found; unreachable frames and closed shadow roots are reported, never a silent pass', nonRoot, async () => {
  const http = await import('node:http');
  const BAD = '<!doctype html><html lang="en"><title>f</title><body><img src="data:,"><input type="text"></body></html>';
  const a = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(q.url === '/frame' ? BAD
    : q.url === '/cross' ? CLEAN.replace('</main>', '<iframe title="pay" src="http://localhost:6097/frame"></iframe></main>')
    : CLEAN.replace('</main>', '<iframe title="checkout" src="/frame"></iframe><iframe title="inline" srcdoc=\'' + BAD.replace(/"/g, '&quot;') + '\'></iframe></main>')); });
  const b = http.createServer((_q, s) => { s.setHeader('content-type', 'text/html'); s.end(BAD); });
  await new Promise<void>(r => a.listen(6096, '127.0.0.1', r)); await new Promise<void>(r => b.listen(6097, '127.0.0.1', r));
  let browser: any;
  try {
    browser = (await launchBrowser()).browser;
    const p = await (await browser.newContext()).newPage();
    await p.goto('http://127.0.0.1:6096/'); await p.waitForLoadState('load');
    const fs = await auditPage(p, {});
    const inFrame = fs.filter(f => /inside an embedded frame/.test(f.message)).map(f => (f.evidence as any).rule).sort();
    assert.deepEqual([...new Set(inFrame)], ['image-alt', 'label'], JSON.stringify(fs.map(f => f.message)));
    assert.ok(!fs.some(f => /audit-incomplete/.test(f.message)), 'all same-origin frames audited');
    await p.goto('http://127.0.0.1:6096/cross'); await p.waitForLoadState('load');
    const cross = await auditPage(p, {});
    assert.ok(cross.some(f => (f.evidence as any).rule === 'image-alt' && (f.evidence as any).frame) || cross.some(f => /\[audit-incomplete\].*frame/.test(f.message)), 'cross-origin frame: audited or reported: ' + JSON.stringify(cross.map(f => f.message)));
    await p.setContent(CLEAN.replace('</main>', '<div id="host"></div><script>const r = document.getElementById("host").attachShadow({ mode: "closed" }); r.innerHTML = \'<img src="data:,"><input>\';</script></main>'));
    const sh = await auditPage(p, {});
    assert.ok(sh.some(f => (f.evidence as any).rule === 'shadow-not-audited' && /1 closed shadow root/.test(f.message)), JSON.stringify(sh.map(f => f.message)));
    await p.setContent(CLEAN);
    assert.deepEqual((await auditPage(p, {})).map(f => f.message), [], 'clean page still clean');
  } finally { await browser?.close(); a.close(); b.close(); }
});
