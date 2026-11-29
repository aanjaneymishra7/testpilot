/** Phase 4 step 3: each mobile check finds its planted problem and passes a clean page (real Chrome, emulated iPhone SE). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { launchBrowser } from '../src/engine/browser.js';
import { checkMobile } from '../src/visual/mobile-checks.js';
import { resolveDevices } from '../src/visual/devices.js';
import { executeRun, newRun } from '../src/engine/run.js';
import http from 'node:http';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const META = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const BTN = '<button style="width:48px;height:48px">Go</button>';
const pages: Record<string, string> = {
  clean: `${META}<style>body{font-size:16px}</style><h1>Hi</h1><p>Read the <a href="/x">terms</a> here.</p>${BTN}<header style="position:sticky;top:0;height:60px">Nav</header>`,
  overflow: `${META}${BTN}<div id="wide" style="width:900px;height:10px"></div>`,
  nometa: `${BTN}<p>x</p>`,
  badmeta: `<meta name="viewport" content="width=1024">${BTN}`,
  noscale: `<meta name="viewport" content="width=device-width, user-scalable=no">${BTN}`,
  tinytap: `${META}<button id="tiny" style="width:20px;height:20px;padding:0">x</button>`,
  overlap: `${META}<div style="position:relative;height:60px">${BTN}<button style="position:absolute;top:10px;left:10px;width:48px;height:48px">B</button></div>`,
  tinytext: `${META}${BTN}<p style="font-size:9px">fine print</p>`,
  fixed: `${META}${BTN}<div id="cookie" style="position:fixed;bottom:0;left:0;right:0;height:60%;background:#eee">Accept cookies</div>`,
};
const expect: Record<string, RegExp> = { overflow: /sideways/, nometa: /No <meta name="viewport">/, badmeta: /width=device-width/, noscale: /blocks zooming/, tinytap: /smaller than 44/, overlap: /overlap/, tinytext: /smaller than 12px/, fixed: /covers \d+% of the screen/ };

test('mobile checks: clean page has no findings; every planted problem is found (and only its check fires)', nonRoot, async () => {
  const { browser } = await launchBrowser();
  try {
    const d = resolveDevices([{ id: 'iphone-se' }])[0];
    const ctx = await browser.newContext({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.dpr, isMobile: true, hasTouch: true, userAgent: d.ua });
    const page = await ctx.newPage();
    for (const [name, html] of Object.entries(pages)) {
      await page.setContent(`<!doctype html><html><head>${html.includes('<meta') ? html.slice(0, html.indexOf('>') + 1) : ''}</head><body>${html.includes('<meta') ? html.slice(html.indexOf('>') + 1) : html}</body></html>`);
      const msgs = (await checkMobile(page, d.name)).map(f => f.message);
      if (name === 'clean') { assert.deepEqual(msgs, [], 'clean page'); continue; }
      assert.ok(msgs.some(m => expect[name].test(m)), `${name}: ${JSON.stringify(msgs)}`);
      for (const [other, re] of Object.entries(expect)) if (other !== name && !(name === 'nometa' && other === 'badmeta')) assert.ok(!msgs.some(m => re.test(m)), `${name} also fired ${other}: ${JSON.stringify(msgs)}`);
      assert.ok(msgs.every(m => m.startsWith('[iphone-se-portrait] ')));
    }
  } finally { await browser.close(); }
});

test('mobile checks run inside a real crawl and land in the run findings (desktop-only runs get none)', nonRoot, async () => {
  const srv = http.createServer((_q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<!doctype html><h1>No viewport tag</h1>${BTN}`); });
  await new Promise<void>(r => srv.listen(6072, '127.0.0.1', r));
  try {
    const base = { url: 'http://127.0.0.1:6072/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-mob' };
    const a = await executeRun({ ...base, visual: { devices: [{ id: 'pixel-8' }] } } as any, newRun());
    assert.ok(a.findings.some(f => f.type === 'mobile' && /\[pixel-8-portrait\] No <meta/.test(f.message)), JSON.stringify(a.findings.map(f => f.message)));
    const b = await executeRun({ ...base, visual: {} } as any, newRun());
    assert.ok(!b.findings.some(f => f.type === 'mobile'));
  } finally { srv.close(); }
});
