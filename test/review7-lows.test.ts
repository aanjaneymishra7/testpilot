/** Round 7 low findings: exact per-org cap, HSTS, fixed-time reset answers, invites need an explicit Accept. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { Worker } from '../src/runs/worker.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };

test('#6 the per-org running cap holds exactly when many workers claim at the same moment', needsPg, async () => {
  const t = await platform({ guard } as any);
  const u = await t.user('cap@x.io'); const org = (await t.as(u).post('/orgs', { name: 'C' })).json().id;
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 6; i++) await t.as(u).post(`/orgs/${org}/runs`, { url: `https://r${round}-${i}.io/` });
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    const ex: any = async (_c: any, r: any) => { await gate; return { ...r, status: 'passed', pagesVisited: [], findings: [], requests: [], steps: [], artifacts: [] }; };
    const ws = Array.from({ length: 6 }, () => new Worker(t.db, t.secretBox, { executor: ex, outRoot: t.outRoot, perOrgRunning: 2 }));
    const all = ws.map(w => w.runOnce()); await new Promise(r => setTimeout(r, 400));
    assert.equal((await t.db.query(`select count(*)::int n from runs where status = 'running'`)).rows[0].n, 2, `round ${round}`);
    release(); await Promise.all(all);
    const w = new Worker(t.db, t.secretBox, { executor: ex, outRoot: t.outRoot, perOrgRunning: 2 }); while (await w.runOnce());
  }
});

test('#7 HSTS is sent on https deployments, never on plain-http development', needsPg, async () => {
  const s = await platform();
  assert.equal((await s.get('/login')).headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.equal((await s.post('/auth/login', { email: 'a@x.io', password: 'x' })).headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  const d = await platform({ appUrl: 'http://127.0.0.1:4000' } as any);
  assert.equal((await d.get('/login')).headers['strict-transport-security'], undefined);
});

test('#8 forgot-password and resend-verification take the same time for real and unknown emails', needsPg, async () => {
  const t = await platform(); await t.user('real@x.io');
  const time = async (url: string, email: string) => { const s = performance.now(); assert.equal((await t.post(url, { email })).statusCode, 202); return performance.now() - s; };
  for (const url of ['/auth/forgot-password', '/auth/resend-verification']) {
    const real: number[] = [], ghost: number[] = [];
    for (let i = 0; i < 6; i++) { real.push(await time(url, 'real@x.io')); ghost.push(await time(url, `ghost${i}@x.io`)); }
    const med = (a: number[]) => a.sort((x, y) => x - y)[3];
    assert.ok(med(real) >= 245 && med(ghost) >= 245, `${url}: ${med(real).toFixed(0)} / ${med(ghost).toFixed(0)} ms`);
    assert.ok(Math.abs(med(real) - med(ghost)) < 25, `${url}: real ${med(real).toFixed(1)} ms vs unknown ${med(ghost).toFixed(1)} ms`);
  }
});

test('#9 API: previewing an invite changes nothing; it says whether it is for you; accepting is a separate step', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const org = (await t.as(ann).post('/orgs', { name: 'Acme QA' })).json().id;
  await t.as(ann).post(`/orgs/${org}/invites`, { email: 'bob@x.io' }); await t.flush();
  const token = t.mail.link('bob@x.io', '/accept-invite');
  const bob = await t.user('bob@x.io'), eve = await t.user('eve@x.io');
  assert.deepEqual((await t.as(bob).post('/invites/preview', { token })).json(), { orgName: 'Acme QA', role: 'member', forYou: true });
  assert.equal((await t.as(eve).post('/invites/preview', { token })).json().forYou, false);
  assert.equal((await t.as(bob).post('/invites/preview', { token: 'x'.repeat(43) })).statusCode, 400);
  assert.equal((await t.post('/invites/preview', { token })).statusCode, 401);
  assert.equal((await t.as(bob).get(`/orgs/${org}`)).statusCode, 404, 'not a member after preview');
  assert.equal((await t.as(bob).post('/invites/accept', { token })).statusCode, 200);
  assert.equal((await t.as(bob).get(`/orgs/${org}`)).statusCode, 200);
});

test('#9 in Chrome: opening an invite link shows the org and an Accept button; nothing happens until it is clicked', { ...needsPg, ...nonRoot }, async () => {
  const port = 4975, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const ann = await t.user('ann@x.io'); const org = (await t.as(ann).post('/orgs', { name: 'Acme QA' })).json().id;
    await t.as(ann).post(`/orgs/${org}/invites`, { email: 'bob@x.io' }); await t.flush();
    const token = t.mail.link('bob@x.io', '/accept-invite');
    const bob = await t.user('bob@x.io');
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: bob.cookie.split('=')[0], value: bob.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/accept-invite?token=${token}`);
    await page.locator('#accept-invite').waitFor();
    assert.match((await page.locator('#app').textContent())!, /Acme QA/);
    await page.waitForTimeout(500);
    assert.equal((await t.db.query('select count(*)::int n from memberships where user_id = $1', [bob.id])).rows[0].n, 0, 'just opening the link joins nothing');
    await page.click('#accept-invite');
    await page.waitForURL(new RegExp(`/app/orgs/${org}$`));
    assert.equal((await t.db.query('select count(*)::int n from memberships where user_id = $1', [bob.id])).rows[0].n, 1, 'joined after clicking');
  } finally { await browser.close(); await t.app.close(); }
});
