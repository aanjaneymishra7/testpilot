/** Phase 8 (part): Plan page API, operator support tool (audit log), and the dashboard Plan page. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { needsPg, ADMIN_URL } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { setPlanManually } from '../src/orgs/plans.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const support = (url: string, ...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(res => {
  const p = spawn(process.execPath, ['--import', 'tsx', 'scripts/support.ts', ...args], { env: { PATH: process.env.PATH!, DATABASE_URL: url } });
  let out = '', err = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d); p.on('close', code => res({ code, out, err }));
});

test('plan API: members see plan + usage (this org, this month); only owners see history; other orgs 404', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const o = await t.user('own@x.io'); const org = (await t.as(o).post('/orgs', { name: 'Acme' })).json().id;
  const m = await t.user('mem@x.io'); await t.db.query(`insert into memberships (org_id, user_id, role) select $1, id, 'member' from users where email = 'mem@x.io'`, [org]);
  const x = await t.user('x@x.io'); const other = (await t.as(x).post('/orgs', { name: 'Other' })).json().id;
  const run = (orgId: string, shots: number, when = 'now()') => t.db.query(`insert into runs (org_id, target_url, config, summary, status, created_at, finished_at) values ($1,'http://x/','{}',$2,'passed',${when},now())`, [orgId, { visualShots: Array.from({ length: shots }, (_, i) => ({ key: 'k' + i })) }]);
  await run(org, 3); await run(org, 2); await run(org, 50, "now() - interval '40 days'"); await run(other, 9);
  await setPlanManually(t.db as any, org, 'pro', 'alice@support', 'Comped for beta feedback');
  const own = (await t.as(o).get(`/orgs/${org}/plan`)).json();
  assert.deepEqual([own.plan, own.usage.runs, own.usage.screenshots], ['pro', 2, 5]);
  assert.deepEqual(own.plans.map((p: any) => p.name), ['free', 'pro', 'team']);
  assert.deepEqual(own.history.map((h: any) => [h.from_plan, h.to_plan, h.reason]), [['free', 'pro', 'Comped for beta feedback']]);
  assert.ok(!JSON.stringify(own).includes('alice@support'), 'operator identity is internal');
  const mem = (await t.as(m).get(`/orgs/${org}/plan`)).json();
  assert.equal(mem.plan, 'pro'); assert.equal(mem.history, undefined, 'members: no history');
  assert.equal((await t.as(x).get(`/orgs/${org}/plan`)).statusCode, 404);
});

test('support tool: find / show / set-plan (validated, audited, no-op on same plan) / history', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const url = ADMIN_URL.replace('/postgres?', `/${(await t.db.query('select current_database() d')).rows[0].d}?`);
  const o = await t.user('owner@shop.io'); const org = (await t.as(o).post('/orgs', { name: 'Shop Ltd' })).json().id;
  let r = await support(url, 'find', 'owner@shop.io'); assert.equal(r.code, 0, r.err); assert.equal(JSON.parse(r.out)[0].id, org);
  r = await support(url, 'find', 'Shop'); assert.equal(JSON.parse(r.out)[0].name, 'Shop Ltd');
  // Phase 0 (R24): emails containing LIKE characters are still found exactly
  const o2 = await t.user('first_last%x@shop.io'); const org2 = (await t.as(o2).post('/orgs', { name: 'Under Score' })).json().id;
  r = await support(url, 'find', 'first_last%x@shop.io'); assert.equal(r.code, 0, r.err); assert.deepEqual(JSON.parse(r.out).map((x: any) => x.id), [org2]);
  // Phase 0 (R24): a flag is never taken as another flag's value; "toString" is not a plan
  for (const bad of [['set-plan', org, 'pro', '--by', '--reason', 'operator missing here'], ['set-plan', org, 'toString', '--by', 'bob', '--reason', 'inherited key']]) {
    r = await support(url, ...bad); assert.equal(r.code, 2, bad.join(' ') + ' ' + r.err);
  }
  await assert.rejects(setPlanManually(t.db as any, org, 'constructor', 'bob', 'inherited key test'), /plan must be one of/);
  await assert.rejects(setPlanManually(t.db as any, org, 'pro', '--reason', 'flag as operator'), /--by/);
  r = await support(url, 'find', '%_%'); assert.deepEqual(JSON.parse(r.out), [], 'LIKE wildcards are literal');
  for (const bad of [['set-plan', org, 'gold', '--by', 'bob', '--reason', 'upgrade please'], ['set-plan', org, 'pro', '--reason', 'no operator given'], ['set-plan', org, 'pro', '--by', 'bob'], ['set-plan', org, 'pro', '--by', 'bob', '--reason', 'x'], ['set-plan', 'not-a-uuid', 'pro', '--by', 'bob', '--reason', 'valid reason'], ['nope']]) {
    r = await support(url, ...bad); assert.equal(r.code, 2, bad.join(' ') + ' ' + r.err);
  }
  assert.equal((await t.db.query(`select plan from orgs where id = $1`, [org])).rows[0].plan, 'free', 'nothing changed by bad commands');
  r = await support(url, 'set-plan', org, 'team', '--by', 'bob@support', '--reason', 'Enterprise trial, ticket #123'); assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { changed: true, from: 'free', to: 'team' });
  r = await support(url, 'set-plan', org, 'team', '--by', 'bob@support', '--reason', 'again, same plan'); assert.deepEqual(JSON.parse(r.out), { changed: false, from: 'team', to: 'team' });
  r = await support(url, 'history', org);
  assert.deepEqual(JSON.parse(r.out).map((h: any) => [h.from_plan, h.to_plan, h.by_operator, h.reason]), [['free', 'team', 'bob@support', 'Enterprise trial, ticket #123']]);
  r = await support(url, 'show', org); const s = JSON.parse(r.out);
  assert.deepEqual([s.plan, s.owners, s.history.length], ['team', ['owner@shop.io'], 1]);
  // two operators at once: both changes recorded, each with the right "from"
  await Promise.all([setPlanManually(t.db as any, org, 'pro', 'a@s', 'concurrent change one'), setPlanManually(t.db as any, org, 'free', 'b@s', 'concurrent change two')]);
  const h = (await t.db.query(`select from_plan, to_plan from plan_changes where org_id = $1 order by id`, [org])).rows;
  for (let i = 1; i < h.length; i++) assert.equal(h[i].from_plan, h[i - 1].to_plan, 'audit chain unbroken: ' + JSON.stringify(h));
  assert.equal((await t.db.query(`select plan from orgs where id = $1`, [org])).rows[0].plan, h[h.length - 1].to_plan);
});

test('E2E in Chrome: Plan tab shows plan, usage, plan table; owners see history, members do not', { ...needsPg, ...nonRoot }, async () => {
  const port = 4979, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const o = await t.user('o@x.io'); const org = (await t.as(o).post('/orgs', { name: 'Acme' })).json().id;
    const m = await t.user('m@x.io'); await t.db.query(`insert into memberships (org_id, user_id, role) select $1, id, 'member' from users where email = 'm@x.io'`, [org]);
    await setPlanManually(t.db as any, org, 'pro', 'ops', 'Annual contract signed <b>offline</b>');
    const open = async (u: any) => { const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]); const p = await ctx.newPage(); await p.goto(`${base}/app/orgs/${org}`); await p.click('a:has-text("Plan")'); await p.locator('#current-plan').waitFor({ timeout: 15000 }); return p; };
    const po = await open(o);
    assert.equal(await po.locator('#current-plan strong').textContent(), 'pro');
    assert.match(await po.locator('#plans tr.current').innerText(), /^pro \(current\)\s+6\s+yes\s+150$/);
    assert.equal(await po.locator('#plan-history td', { hasText: 'Annual contract signed <b>offline</b>' }).count(), 1, 'reason shown as text, not HTML');
    const pm = await open(m);
    assert.equal(await pm.locator('#plan-history').count(), 0); assert.equal(await pm.getByText('Plan changes').count(), 0);
  } finally { await browser.close(); await t.app.close(); }
});
