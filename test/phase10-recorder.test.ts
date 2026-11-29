/** Phase 10 step 2: record a test by clicking. Local fixture site; the recorder's browser runs in safe mode. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const at = (x: number, y: number, w = 160, hh = 40) => `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${hh}px`;
const hits: string[] = [];
const site = (port: number) => http.createServer((q, s) => {
  hits.push(`${q.method} ${q.url}`); s.setHeader('content-type', 'text/html; charset=utf-8');
  if (q.url === '/about') { s.end(`<!doctype html><html lang="en"><title>About</title><body style="margin:0"><h1>About us</h1></body></html>`); return; }
  s.end(`<!doctype html><html lang="en"><title>Home</title><body style="margin:0">
  <a href="/about" style="${at(10, 10)}">About</a>
  <label style="${at(10, 70, 300)}">Password <input type="password" id="pw"></label>
  <form method="post" action="/account/delete" style="${at(10, 130)}"><button style="width:150px;height:36px">Next</button></form>
  <button style="${at(10, 190)}" onclick="0">Delete account</button>
  <a href="http://127.0.0.2:${port}/elsewhere" style="${at(10, 250)}">Elsewhere</a>
  <button style="${at(10, 310)}" onclick="fetch('/api/save',{method:'POST'})">Save draft</button>
  <p style="${at(400, 10, 300)}">Welcome back</p></body></html>`);
});

test('recorder API: clicks become steps; passwords never stored; dangerous and off-site refused; safe mode; per-user sessions', { ...needsPg, ...nonRoot }, async () => {
  const s = site(6511); await new Promise<void>(r => s.listen(6511, '127.0.0.1', r));
  const t = await platform({ allowPrivateTargets: true, recorder: true } as any);
  try {
    const u = await t.user('r@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6511/', maxPages: 1 } })).json();
    let r = await t.as(u).post(`/orgs/${org}/projects/${p.id}/recorder`, {}); assert.equal(r.statusCode, 200, r.body);
    const sid = r.json().id; const rb = `/orgs/${org}/recorder/${sid}`;
    const act = async (a: object) => { const x = await t.as(u).post(rb, a); assert.equal(x.statusCode, 200, x.body); if (process.env.DBG) console.log(JSON.stringify(a), x.body.slice(0, 300)); return x.json(); };
    const f = await t.as(u).get(rb + '/frame'); assert.equal(f.headers['content-type'], 'image/jpeg'); assert.ok(f.rawPayload.length > 1000);
    let st = await act({ kind: 'click', x: 90, y: 190 }); assert.match(st.message, /Not recorded: "Delete account"/);
    st = await act({ kind: 'click', x: 60, y: 148 }); assert.match(st.message, /sends a form that changes data/);
    st = await act({ kind: 'click', x: 200, y: 90 }); assert.equal(st.field.kind, 'password');
    st = await act({ kind: 'type', text: 'Zq-Secret-77' }); assert.deepEqual(st.steps.at(-1), { action: 'type', target: 'the "Password" field', value: '{{password}}' });
    st = await act({ kind: 'click', x: 90, y: 330 });   // Save draft: recorded click, but its POST is blocked (safe mode)
    st = await act({ kind: 'check', text: 'Welcome back' }); assert.deepEqual(st.steps.at(-1), { action: 'check', expect: 'the page shows "Welcome back"' });
    st = await act({ kind: 'check', text: 'Not here' }); assert.match(st.message, /is not on the page/);
    st = await act({ kind: 'click', x: 90, y: 270 }); assert.equal(st.path, '/', 'off-site link did not leave the site');
    st = await act({ kind: 'goto', path: 'http://127.0.0.2:6511/x' }); assert.match(st.message, /Recording stays on/);
    st = await act({ kind: 'click', x: 60, y: 28 }); assert.equal(st.path, '/about');
    assert.deepEqual(st.steps.map((x: any) => x.action), ['goto', 'type', 'click', 'check', 'click']);
    assert.ok(!JSON.stringify(st).includes('Zq-Secret-77'));
    assert.ok(!hits.some(h => h.startsWith('POST')), 'no write reached the site: ' + hits.filter(h => h.startsWith('POST')));
    assert.ok(!hits.some(h => h.includes('/elsewhere')), 'other site never opened');
    // isolation: another member can't use it; another org can't see it
    const m = await t.user('m@x.io'); await t.as(u).post(`/orgs/${org}/members`, { email: 'm@x.io', role: 'member' }).catch(() => {});
    assert.equal((await t.as(m).get(rb)).statusCode, 404);
    const o2 = (await t.as(m).post('/orgs', { name: 'O2' })).json().id;
    assert.equal((await t.as(m).get(`/orgs/${o2}/recorder/${sid}`)).statusCode, 404);
    assert.equal((await t.as(u).post(rb, { kind: 'click', x: 99999, y: 1 })).statusCode, 400);
    assert.equal((await t.as(u).post(rb, { kind: 'eval', code: '1' })).statusCode, 400);
    // a new session for the same user replaces the old one
    const sid2 = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/recorder`, {})).json().id;
    assert.equal((await t.as(u).get(rb)).statusCode, 404); assert.equal((await t.as(u).del(`/orgs/${org}/recorder/${sid2}`)).statusCode, 204);
  } finally { await t.app.close(); s.close(); }
});

test('recorder is off unless enabled', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t.user('x@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6512/', maxPages: 1 } })).json();
    assert.equal((await t.as(u).get(`/orgs/${org}/recorder`)).json().enabled, false);
    assert.equal((await t.as(u).post(`/orgs/${org}/projects/${p.id}/recorder`, {})).statusCode, 503);
  } finally { await t.app.close(); }
});

test('dashboard: record by clicking on the screenshot and save as a test', { ...needsPg, ...nonRoot }, async () => {
  const s = site(6513); await new Promise<void>(r => s.listen(6513, '127.0.0.1', r));
  const port = 4992; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true, recorder: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('d@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6513/', maxPages: 1 } })).json();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/projects/${p.id}`);
    await page.click('#record-test'); const img = page.locator('#rec-frame'); await img.waitFor();
    await page.waitForFunction(() => (document.getElementById('rec-frame') as HTMLImageElement).naturalWidth > 0);
    await img.scrollIntoViewIfNeeded(); await page.evaluate(() => document.getElementById('rec-frame')!.scrollIntoView({ block: 'start' }));
    const box = (await img.boundingBox())!; const sx = box.width / 1280;
    await page.mouse.click(box.x + 200 * sx, box.y + 90 * sx); await page.locator('#rec-field input').waitFor();
    await page.fill('#rec-field input', 'Zq-Secret-77'); await page.click('#rec-type');
    await page.fill('#rec-check', 'Welcome back'); await page.click('#rec-add-check');
    await page.waitForFunction(() => document.querySelectorAll('#rec-steps li').length === 3);
    await page.fill('#rec-name', 'Recorded login'); await page.click('#rec-save'); await page.locator('#tests-table').waitFor();
    const saved = (await t.as(u).get(`/orgs/${org}/projects/${p.id}`)).json().config.tests;
    assert.deepEqual(saved, [{ name: 'Recorded login', plan: [{ action: 'goto', url: '/' }, { action: 'type', target: 'the "Password" field', value: '{{password}}' }, { action: 'check', expect: 'the page shows "Welcome back"' }] }]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); s.close(); }
});
