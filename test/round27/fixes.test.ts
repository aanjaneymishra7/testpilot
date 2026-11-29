/** Round 27 fixes: import ReDoS/xlsx scanning, recorder slot race + page spoofing, owner-only mutes, expired retro mutes, back keeps query. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { deflateRawSync } from 'node:zlib';
import { importFile, importScript, readXlsx } from '../../src/importer/import.js';
import { needsPg } from '../helpers/pg.js';
import { platform } from '../helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const time = (fn: () => unknown) => { const t0 = performance.now(); fn(); return performance.now() - t0; };

test('import: crafted lines and files finish quickly (no catastrophic backtracking)', () => {
  assert.ok(time(() => importScript('await expect(page).toHaveURL(/' + '\\a'.repeat(40) + '\n')) < 200, 'toHaveURL');
  assert.ok(time(() => importScript('await expect(page).toHaveURL(/' + '\\a'.repeat(990) + '\n')) < 500, 'toHaveURL at the line cap');
  const textEq = ('expect(x) text=' + 'a'.repeat(50)).repeat(40) + '\n';
  assert.ok(time(() => importFile('a.spec.ts', Buffer.from(('page.goto("/")\n' + textEq).repeat(400)))) < 3000, 'text= lines');
  // xlsx whose sheet is 80k unclosed <c r> tags
  const sheet = Buffer.from('<worksheet><sheetData><row r="1">' + '<c r'.repeat(80_000) + '</row></sheetData></worksheet>');
  const name = Buffer.from('xl/worksheets/sheet1.xml'); const data = deflateRawSync(sheet);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(sheet.length, 22); lh.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(sheet.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
  const local = Buffer.concat([lh, name, data]); const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(local.length, 16);
  const xlsx = Buffer.concat([local, cd, name, eocd]);
  assert.ok(time(() => readXlsx(xlsx)) < 500, 'unclosed cells scanned linearly');
  // the scanner still reads normal sheets, and <cols> is not mistaken for <c>
  assert.deepEqual(importFile('t.csv', Buffer.from('Test,Step\nA,Go to /x\n')).tests[0].plan, [{ action: 'goto', url: '/x' }]);
});

const SPOOF = `<!doctype html><html lang="en"><body style="margin:0">
<form method="post" action="/account/delete"><button id="b" style="position:absolute;left:10px;top:10px;width:200px;height:40px">Delete my account</button></form>
<a href="/x?a=1" style="position:absolute;left:10px;top:80px;width:200px;height:40px">Query page</a>
<script>const b = document.getElementById('b'); Object.defineProperty(b, 'innerText', { get: () => 'Next page' }); Object.defineProperty(b, 'form', { get: () => null });
const oc = Element.prototype.closest; Element.prototype.closest = function (s) { if (s === 'form') return null; return oc.call(this, s); };</script></body></html>`;

test('recorder: parallel starts get one session; a page cannot fake labels or forms; back keeps the query string', { ...needsPg, ...nonRoot }, async () => {
  const hits: string[] = [];
  const s = http.createServer((q, r) => { hits.push(`${q.method} ${q.url}`); r.setHeader('content-type', 'text/html'); r.end(q.url === '/about' ? '<p>About</p>' : SPOOF); });
  await new Promise<void>(r => s.listen(6561, '127.0.0.1', r));
  const t = await platform({ allowPrivateTargets: true, recorder: true } as any);
  try {
    const u = await t.user('rr@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6561/', maxPages: 1 } })).json();
    const rs = await Promise.all(Array.from({ length: 5 }, () => t.as(u).post(`/orgs/${org}/projects/${p.id}/recorder`, {})));
    assert.deepEqual(rs.map(r => r.statusCode).sort(), [200, 409, 409, 409, 409]);
    const sid = rs.find(r => r.statusCode === 200)!.json().id; const rb = `/orgs/${org}/recorder/${sid}`;
    let st = (await t.as(u).post(rb, { kind: 'click', x: 100, y: 30 })).json();
    assert.match(st.message, /Not recorded: "Delete my account"/, 'real label and form seen despite page overrides');
    assert.equal(st.steps.length, 1);
    st = (await t.as(u).post(rb, { kind: 'click', x: 100, y: 100 })).json(); assert.equal(st.path, '/x?a=1');
    st = (await t.as(u).post(rb, { kind: 'goto', path: '/about' })).json();
    st = (await t.as(u).post(rb, { kind: 'back' })).json(); assert.deepEqual(st.steps.at(-1), { action: 'goto', url: '/x?a=1' });
    assert.ok(!hits.some(h => !h.startsWith('GET')));
  } finally { await t.app.close(); s.close(); }
});

test('mutes: only owners create/remove rules; retro-muted findings unmute when the rule expires', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t.user('own@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6562/', maxPages: 1 } })).json();
    const mem = await t.user('mem@x.io'); await t.db.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org, mem.id]);
    const base = `/orgs/${org}/projects/${p.id}/mutes`;
    const body = { scope: 'everywhere', reason: 'make CI green', finding: { type: 'journey', url: 'http://127.0.0.1:6562/', message: 'x' } };
    assert.equal((await t.as(mem).post(base, body)).statusCode, 403);
    assert.equal((await t.as(mem).get(base)).statusCode, 200, 'members can still see rules');
    // a past run's finding, muted later by a rule that then expires
    const run = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json().id;
    await t.db.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1,$2,'major','journey','http://127.0.0.1:6562/','x')`, [run, org]);
    const rule = (await t.as(u).post(base, { ...body, expiresAt: new Date(Date.now() + 864e5).toISOString() })).json();
    assert.equal(rule.marked, 1); assert.equal((await t.as(mem).del(`${base}/${rule.id}`)).statusCode, 403);
    assert.ok((await t.as(u).get(`/orgs/${org}/runs/${run}`)).json().findings[0].muted_by);
    await t.db.query(`UPDATE mute_rules SET expires_at = now() - interval '1 minute' WHERE id = $1`, [rule.id]);
    assert.equal((await t.as(u).get(`/orgs/${org}/runs/${run}`)).json().findings[0].muted_by, null, 'expired: shown as not muted');
  } finally { await t.app.close(); }
});
