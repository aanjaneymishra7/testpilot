/** Phase 7 step 2: keyboard + reduced-motion checks on planted problems (real Chrome). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { launchBrowser } from '../src/engine/browser.js';
import { keyboardCheck } from '../src/a11y/keyboard.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const wrap = (body: string, css = '') => `<!doctype html><html lang="en"><head><title>t</title><style>body{margin:0} ${css}</style></head><body>${body}</body></html>`;
const CLEAN = '<nav><a href="/a">About</a> <a href="/b">Shop</a></nav><main><label>Email <input></label><button>Send</button></main>';
const cases: Record<string, [string, string, RegExp]> = {
  'focus-visible': [CLEAN, '*:focus{outline:none}', /3|4 element\(s\) show no visible change/],
  'keyboard-trap': ['<a href="/a">A</a><input id="t" onkeydown="if(event.key===\'Tab\'){event.preventDefault()}"><a href="/b">B</a>', '', /stuck at input#t/],
  'keyboard-unreachable': ['<a href="/a">A</a><a href="/x" id="skip" onfocus="document.getElementById(\'b\').focus()">X</a><a href="/b" id="b">B</a>', '', /1 interactive element\(s\) can't be reached/],
  'tabindex-positive': ['<a href="/a">A</a><div style="height:1200px"></div><a href="/b" tabindex="1">B</a>', '', /Positive tabindex/],
  'focus-order': ['<a href="/a">A</a><div style="height:1200px"></div><a href="/b" tabindex="1">B</a>', '', /jumps back up the page/],
  'reduced-motion': [CLEAN + '<div class="spin">.</div>', '@keyframes s{to{transform:rotate(1turn)}} .spin{animation:s 1s linear infinite}', /keep running/],
};

test('keyboard: clean page passes; each planted problem is found; reduced-motion respected when handled', nonRoot, async () => {
  const { browser } = await launchBrowser();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(wrap(CLEAN));
    assert.deepEqual((await keyboardCheck(p)).map(f => f.message), [], 'clean');
    for (const [rule, [body, css, re]] of Object.entries(cases)) {
      await p.setContent(wrap(body, css));
      const fs = await keyboardCheck(p);
      const f = fs.find(x => (x.evidence as any).rule === rule);
      assert.ok(f && re.test(f.message), `${rule}: ${JSON.stringify(fs.map(x => x.message))}`);
    }
    await p.setContent(wrap(CLEAN + '<div class="spin">.</div>', '@keyframes s{to{transform:rotate(1turn)}} .spin{animation:s 1s linear infinite} @media (prefers-reduced-motion: reduce){.spin{animation:none}}'));
    assert.deepEqual((await keyboardCheck(p)).map(f => f.message), [], 'animation stops under reduced motion');
    assert.equal(await p.evaluate(() => document.activeElement === document.body), true, 'no focus left behind for screenshots');
    assert.equal(await p.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), false, 'media emulation restored');
  } finally { await browser.close(); }
});

test('keyboard: Enter/Space never pressed (a form is never submitted); hanging page → incomplete', nonRoot, async () => {
  const { browser } = await launchBrowser();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(wrap('<form onsubmit="window.__sub=1;return false"><input><button>Go</button></form><button onclick="window.__clk=1">x</button>'));
    await keyboardCheck(p);
    assert.deepEqual(await p.evaluate(() => [(window as any).__sub, (window as any).__clk]), [undefined, undefined]);
    await p.setContent(wrap(CLEAN + '<script>document.addEventListener("keydown", () => { for (;;) {} })</script>'));
    const t0 = Date.now(); const fs = await keyboardCheck(p);
    assert.ok(Date.now() - t0 < 60_000); assert.ok(fs.some(f => /keyboard-incomplete/.test(f.message)), JSON.stringify(fs.map(f => f.message)));
  } finally { await browser.close(); }
});
