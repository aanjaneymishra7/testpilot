import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import type { Browser } from 'playwright-core';
import { launchBrowser } from '../src/engine/browser.js';
import { testForms } from '../src/engine/formValidation.js';

// Tiny app: /buggy has a 500 on long input, reflected XSS and no email validation; /good validates properly.
const page = (action: string, render: boolean) => `<!doctype html><form id=f><input name=name id=nm><input type=email name=email id=em><button>Go</button></form><div id=out></div>
<script>f.onsubmit=async e=>{e.preventDefault();const r=await fetch('${action}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:nm.value,email:em.value})});
${render ? "out.innerHTML='Hello '+nm.value" : "out.textContent='Hello '+nm.value"}}</script>`;
const srv = http.createServer((req, res) => {
  if (req.url === '/buggy') return res.end(page('/api/buggy', true));
  if (req.url === '/good') return res.end(page('/api/good', false));
  if (!req.url!.startsWith('/api/')) { res.writeHead(404); return res.end(); }
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const d = JSON.parse(b || '{}');
    if (req.url === '/api/buggy') { res.writeHead(d.name.length > 255 ? 500 : 200); return res.end('{}'); }
    const bad = !/^[^@\s]+@[^@\s]+\.\w+$/.test(d.email) || d.name.length > 255 || !d.name.trim();
    res.writeHead(bad ? 400 : 200); res.end('{}');
  });
});
let browser: Browser;
before(async () => { await new Promise<void>(r => srv.listen(5081, r)); browser = (await launchBrowser()).browser; });
after(async () => { await browser.close(); srv.close(); });

test('buggy form: 500 on long input, XSS, invalid email accepted, with screenshots + repro', async () => {
  const p = await browser.newPage(); await p.goto('http://localhost:5081/buggy');
  const f = await testForms(p, '/tmp/tp-forms', 30);
  const m = f.map(x => x.message).join('\n');
  assert.match(m, /Server error 500 .* "name" = very long input/);
  assert.match(m, /XSS: payload in "name"/);
  assert.match(m, /accepted invalid email/);
  const xss = f.find(x => x.message.startsWith('XSS'))!;
  assert.ok(xss.screenshot && existsSync(xss.screenshot), 'screenshot saved');
  assert.ok(xss.repro!.length >= 3);
});

test('good form: no findings', async () => {
  const p = await browser.newPage(); await p.goto('http://localhost:5081/good');
  assert.deepEqual((await testForms(p, '/tmp/tp-forms', 30)).map(x => x.message), []);
});
