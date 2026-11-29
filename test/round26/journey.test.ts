// PoC A: a value typed into a password field reaches the AI when page JS mirrors it into a clickable element's text.
// PoC B: the new dangerous-form detection misses a type=button that submits via JS (requestSubmit): it is clicked and the POST is sent
//        (in a real run safe mode's network guard is the remaining barrier; in aggressive mode nothing else stops a neutral label).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../src/engine/browser.ts';
import { runJourney } from '../../src/ai/journey.ts';

const PAGE = `<!doctype html><form id=f method=post action=/account/close><label for=pw>Password</label><input id=pw type=password>
<button type=button id=echo>Hi</button><button type=button onclick="document.getElementById('f').requestSubmit()">Next</button></form>
<script>pw.addEventListener('input', () => { echo.textContent = 'Remember: ' + pw.value })</script>`;

test('R26: a password copied by page JS never reaches the AI or the steps; a JS submit in a POST form is never clicked', async () => {
  const posts: string[] = [];
  const srv = http.createServer((req, res) => { if (req.method === 'POST') posts.push(req.url!); res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise<void>(r => srv.listen(6403, '127.0.0.1', r));
  const { browser } = await launchBrowser();
  const prompts: string[] = [];
  const ai: any = { provider: 'fake', complete: async ({ user }: any) => { prompts.push(user); return '-1'; } };
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto('http://127.0.0.1:6403/');
    const ctx = { siteUrl: 'http://127.0.0.1:6403/', ai, outDir: await mkdtemp(join(tmpdir(), 'bi26j-')), secrets: { password: 'S3cretPW-zz91' }, writesBlocked: () => 0, readOnly: true };
    const r = await runJourney(page, [
      { action: 'type', target: 'the "Password" field', value: '{{password}}' },
      { action: 'click', target: 'whatever proceeds' },          // ambiguous -> AI chooses among element labels
    ] as any, ctx);
    const leaked = prompts.some(p => p.includes('S3cretPW-zz91'));
    console.log('steps', JSON.stringify(r.steps.map(s => [s.status, s.reason])), '\nAI prompt contained password:', leaked);
    await page.goto('http://127.0.0.1:6403/');
    const r2 = await runJourney(page, [{ action: 'click', target: 'the "Next" button' }] as any, ctx);
    await page.waitForTimeout(1000);
    console.log('step B', JSON.stringify(r2.steps.map(s => [s.status, s.reason])), 'POSTs reached server:', JSON.stringify(posts));
    assert.ok(prompts.length > 0, 'the ambiguous step really asked the AI');
    assert.equal(leaked, false, 'password reached the AI');
    assert.ok(!JSON.stringify(r.steps).includes('S3cretPW-zz91'), 'password stored in the steps');
    assert.equal(r2.steps[0].status, 'skipped'); assert.deepEqual(posts, [], 'the scripted POST submit happened');
  } finally { await browser.close(); srv.close(); }
});
