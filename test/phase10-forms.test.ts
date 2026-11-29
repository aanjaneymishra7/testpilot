/** Phase 10 step 4: safe-mode form checks. Local fixture site; no write may reach it. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { executeRun, newRun } from '../src/engine/run.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const hits: string[] = [];
const PAGE = `<!doctype html><html lang="en"><title>Forms</title><body>
<form id="login" method="post" action="/login"><input name="u"><input name="p" type="password"><button>Log in</button></form>
<form id="news" method="post" action="/subscribe"><label>Your email <input name="email" type="text"></label><button>Subscribe</button></form>
<form id="good" method="post" action="/contact"><label>Name <input name="name" required></label><label>Email <input name="mail" type="email" required></label><button>Send message</button></form>
<form id="crash" method="post" action="/notes" onsubmit="event.preventDefault(); if (this.note.value.length > 1000) undefinedFn(); else fetch('/notes',{method:'POST'})"><label>Note <textarea name="note"></textarea></label><button>Save note</button></form>
<form id="pay" method="post" action="/pay"><label>Card number <input name="card"></label><button>Pay now</button></form>
<form id="del" method="post" action="/account/remove"><label>Reason <input name="why"></label><button>Delete my account</button></form>
</body></html>`;
const site = () => http.createServer((q, s) => { hits.push(`${q.method} ${q.url}`); s.setHeader('content-type', 'text/html; charset=utf-8'); s.end(PAGE); });

test('form checks: forms without validation are reported, good forms pass, payment/delete/login skipped, nothing sent', nonRoot, async () => {
  const s = site(); await new Promise<void>(r => s.listen(6531, '127.0.0.1', r));
  try {
    hits.length = 0;
    const r = await executeRun({ url: 'http://127.0.0.1:6531/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-p10f', formChecks: true } as any, newRun(), {});
    const f = r.findings.filter(x => x.type === 'form-validation').map(x => `${x.severity}: ${x.message}`);
    assert.ok(f.some(x => /^minor: Form "Subscribe" tried to send all fields empty/.test(x)), f.join('\n'));
    assert.ok(f.some(x => /^major: Form "Subscribe" tried to send an invalid email in "Your email"/.test(x)), f.join('\n'));
    assert.ok(f.some(x => /^info: Form check skipped "Delete my account"/.test(x)), f.join('\n'));
    assert.ok(f.some(x => /^minor: Form "Save note": JavaScript error after a 5000-character value/.test(x)), f.join('\n'));
    assert.ok(f.some(x => /^info: Form check skipped "Pay now": it looks like a payment form/.test(x)), f.join('\n'));
    assert.ok(!f.some(x => /"Send message"|"Log in"/.test(x)), 'good and login forms produce nothing:\n' + f.join('\n'));
    assert.ok(!hits.some(h => !h.startsWith('GET')), 'nothing but GETs reached the site: ' + hits.filter(h => !h.startsWith('GET')));
  } finally { s.close(); }
});

test('form checks are off by default', nonRoot, async () => {
  const s = site(); await new Promise<void>(r => s.listen(6532, '127.0.0.1', r));
  try {
    const r = await executeRun({ url: 'http://127.0.0.1:6532/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-p10f' } as any, newRun(), {});
    assert.ok(!r.findings.some(x => x.type === 'form-validation'));
  } finally { s.close(); }
});
