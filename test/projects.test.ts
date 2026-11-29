/** Phase 3 steps 1, 4, 5: projects, baselines, visual + behaviour regressions, review, isolation, long-poll. Real Chrome. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { Worker } from '../src/runs/worker.js';
import { inProcessExecutor } from '../src/runs/executors.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

let variant = 'base';
const site = http.createServer((q, s) => {
  if (q.url === '/oops') { s.writeHead(500); return s.end('boom'); }
  s.setHeader('content-type', 'text/html');
  const changed = variant === 'changed';
  s.end(`<!doctype html><h1>${q.url === '/about' ? 'About' : 'Home'}</h1><p id="clock">${Date.now()}</p>${changed && q.url === '/about' ? '<div style="width:30px;height:30px;background:red"></div>' : ''}
    <a href="/about">About</a>${changed ? '<a href="/oops">Oops</a>' : ''}`);
});

test('baseline seeded -> unchanged run passes -> regressions found (pixels + new 500) -> accept -> passes again; isolation', { ...needsPg, ...nonRoot }, async () => {
  await new Promise<void>(r => site.listen(6071, '127.0.0.1', r));
  try {
    const t = await platform({ allowPrivateTargets: true } as any);
    const u = await t.user('ann@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
    const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json().key;
    const p = await t.as(u).post(`/orgs/${org}/projects`, { name: 'Site', config: { url: 'http://127.0.0.1:6071/', maxPages: 3, aggressive: false, visual: { masks: ['#clock'], viewports: [{ name: 'desktop', width: 1000, height: 700 }] } } });
    assert.equal(p.statusCode, 201, p.body); const pid = p.json().id;
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
    const run = async () => { const r = await t.app.inject({ method: 'POST', url: `/v1/projects/${pid}/runs`, headers: { authorization: `Bearer ${key}` } }); assert.equal(r.statusCode, 202, r.body); await w.runOnce(); return (await t.app.inject({ method: 'GET', url: `/v1/runs/${r.json().id}`, headers: { authorization: `Bearer ${key}` } })).json(); };

    variant = 'base';
    const r1 = await run(); assert.equal(r1.verdict, 'no-baseline', JSON.stringify(r1.error));
    const base = (await t.as(u).get(`/orgs/${org}/projects/${pid}`)).json().baseline;
    assert.ok(base.some((b: any) => b.key === 'desktop /about') && base.some((b: any) => b.kind === 'behaviour'));
    const r2 = await run(); assert.equal(r2.verdict, 'pass');
    variant = 'changed';
    const r3 = await run(); assert.equal(r3.verdict, 'regressions');
    const diffs = (await t.as(u).get(`/orgs/${org}/runs/${r3.id}/diffs`)).json();
    const about = diffs.find((d: any) => d.key === 'desktop /about'); assert.ok(['changed', 'size-changed'].includes(about.status) && about.diff_file, JSON.stringify(about));
    const beh = diffs.find((d: any) => d.key === 'behaviour'); assert.equal(beh.status, 'regressed'); assert.ok(beh.details.newFindings.some((f: string) => /oops/.test(f)), JSON.stringify(beh.details));
    assert.equal(diffs.find((d: any) => d.key === 'desktop /').status, 'unchanged');
    assert.equal((await t.as(u).get(`/orgs/${org}/runs/${r3.id}/files/${about.diff_file}`)).headers['content-type'], 'image/png');
    for (const d of diffs.filter((x: any) => x.status !== 'unchanged')) assert.equal((await t.as(u).post(`/orgs/${org}/runs/${r3.id}/diffs/accept`, { key: d.key })).statusCode, 200);
    assert.equal((await t.as(u).get(`/v1/runs/${r3.id}`.replace('/v1', `/orgs/${org}`))).json().verdict, 'pass', 'all accepted -> pass');
    const r4 = await run(); assert.equal(r4.verdict, 'pass', 'the accepted state is the new baseline');
    const bl = (await t.as(u).get(`/orgs/${org}/projects/${pid}`)).json().baseline.find((b: any) => b.key === 'desktop /about');
    assert.equal(bl.accepted_by, 'ann@x.io');
    assert.equal((await t.as(u).get(`/orgs/${org}/projects/${pid}/baseline/${bl.file}`)).headers['content-type'], 'image/png');
    for (const f of ['../../etc/passwd', 'x.png', (bl.file[0] === '0' ? '1' : '0') + bl.file.slice(1)]) assert.equal((await t.as(u).get(`/orgs/${org}/projects/${pid}/baseline/${encodeURIComponent(f)}`)).statusCode, 404, 'baseline file ' + f);

    // isolation
    const b = await t.user('b@x.io'); const B = (await t.as(b).post('/orgs', { name: 'B' })).json().id;
    for (const r of await Promise.all([t.as(b).get(`/orgs/${B}/projects/${pid}`), t.as(b).get(`/orgs/${org}/projects/${pid}`), t.as(b).get(`/orgs/${B}/runs/${r3.id}/diffs`),
      t.as(b).post(`/orgs/${B}/runs/${r3.id}/diffs/reject`, { key: 'desktop /about' }), t.as(b).get(`/orgs/${B}/projects/${pid}/baseline/${bl.file}`), t.as(b).post(`/orgs/${B}/projects/${pid}/runs`)]))
      assert.equal(r.statusCode, 404, r.request?.method + ' ' + (r as any).raw?.req?.url + ' ' + r.body);
    assert.equal((await t.db.query(`select count(*)::int n from run_diffs where decision = 'rejected'`)).rows[0].n, 0);
  } finally { site.close(); }
});

test('preview URL override runs read-only on unverified domains; ?wait long-polls; owners only manage projects', needsPg, async () => {
  const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const t = await platform({ guard, domainDeps: { guard } } as any);
  const u = await t.user('ann@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
  const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json().key;
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1, 'P', $2) returning id`, [org, { url: 'https://shop.test/', maxPages: 2, aggressive: true, apiFuzz: true, auth: { loginUrl: 'https://shop.test/login', otp: 'none', identifier: 'qa@shop.test' } }])).rows[0].id;
  const r = await t.app.inject({ method: 'POST', url: `/v1/projects/${pid}/runs`, payload: { url: 'https://pr-42.preview.test/' }, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 202, r.body); assert.deepEqual(r.json().skipped.sort(), ['aggressive', 'apiFuzz', 'login']);
  assert.equal((await t.db.query('select config from runs where id = $1', [r.json().id])).rows[0].config.auth, undefined, 'no login against an unverified preview');
  assert.equal((await t.db.query('select config from runs where id = $1', [r.json().id])).rows[0].config.aggressive, false);
  const t0 = Date.now(); const w = await t.app.inject({ method: 'GET', url: `/v1/runs/${r.json().id}?wait=2`, headers: { authorization: `Bearer ${key}` } });
  assert.equal(w.json().status, 'queued'); assert.ok(Date.now() - t0 >= 1800, 'held until the wait ran out');
  await t.as(u).post(`/orgs/${org}/invites`, { email: 'm@x.io' }); await t.flush(); const tok = t.mail.link('m@x.io', '/accept-invite');
  const m = await t.user('m@x.io'); await t.as(m).post('/invites/accept', { token: tok });
  assert.equal((await t.as(m).post(`/orgs/${org}/projects`, { name: 'x', config: { url: 'https://a.test/' } })).statusCode, 403);
  assert.equal((await t.as(m).del(`/orgs/${org}/projects/${pid}`)).statusCode, 403);
  assert.equal((await t.as(m).post(`/orgs/${org}/projects/${pid}/runs`)).json().error, 'domain_not_verified', 'aggressive project on an unverified domain: refused, not downgraded');
  assert.equal((await t.as(m).post(`/orgs/${org}/projects/${pid}/runs`, { url: 'https://pr-7.preview.test/' })).statusCode, 202, 'members can run (read-only preview)');
});
