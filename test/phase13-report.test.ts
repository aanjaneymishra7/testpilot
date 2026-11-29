import { test } from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers/platform.js';
import { needsPg } from './helpers/pg.js';
import { renderReport, cleanBrand } from '../src/report/run-report.js';
import { EXPLAIN_LIMITS } from '../src/report/routes.js';

const meta = { kind: 'web', target: 'https://a.test', runId: '0123456789abcdef', when: 'now' } as any;

test('report: brand is cleaned and escaped; verdict + baseline diffs render escaped', () => {
  assert.equal(cleanBrand({ color: 'red;}</style><script>' }), undefined, 'bad colour dropped');
  const b = cleanBrand({ name: '<img src=x onerror=1>', watermark: 'W'.repeat(99), color: '#00ff00' })!;
  assert.equal(b.watermark!.length, 40);
  const h = renderReport({ ...meta, brand: b, verdict: 'regressions', diffs: [{ key: '<b>k</b>', kind: 'visual', status: 'changed', ratio: 0.0123 }] }, [], []);
  assert.ok(!h.includes('<img src=x') && h.includes('&lt;img src=x'), 'brand name escaped');
  assert.ok(h.includes('#00ff00') && h.includes('REGRESSIONS') && h.includes('&lt;b&gt;k&lt;/b&gt;') && h.includes('1.23% pixels'));
  assert.ok(renderReport({ ...meta, verdict: 'pass' }, [], []).includes('PASS · no regressions'));
  assert.ok(!renderReport(meta, [], []).includes('Compared with the baseline'));
});

test('branding: owners only; explain: org-scoped, cached, quota, AI off', needsPg, async () => {
  let calls = 0;
  const ai = { complete: async (q: any) => { calls++; assert.ok(!q.user.includes('sk_live_SECRET'), 'secrets scrubbed'); return 'Plain\u0007 words.'; } } as any;
  const t = await platform({ allowPrivateTargets: true, ai } as any);
  try {
    const u = await t.user('o@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const mem = await t.user('m@x.io'); await t.db.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'member')`, [org, mem.id]);
    assert.equal((await t.as(mem).put(`/orgs/${org}/branding`, { name: 'X' })).statusCode, 403);
    assert.deepEqual((await t.as(u).put(`/orgs/${org}/branding`, { name: 'Acme', color: 'nope' })).json().brand, { name: 'Acme' });
    assert.equal((await t.as(mem).get(`/orgs/${org}/branding`)).json().brand.name, 'Acme');

    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6831/', maxPages: 1 } })).json();
    const run = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json().id;
    await t.db.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1,$2,'major','console','http://127.0.0.1:6831/a','key sk_live_SECRET leaked')`, [run, org]);
    const ex = `/orgs/${org}/runs/${run}/findings/0/explain`;
    const r1 = (await t.as(mem).post(ex, {})).json(); assert.equal(r1.text, 'Plain words.'); assert.equal(r1.cached, false);
    assert.equal((await t.as(mem).post(ex, {})).json().cached, true); assert.equal(calls, 1, 'second call cached');
    assert.equal((await t.as(u).post(`/orgs/${org}/runs/${run}/findings/1/explain`, {})).statusCode, 404);
    // another org can't explain this run's finding
    const o2u = await t.user('z@x.io'); const org2 = (await t.as(o2u).post('/orgs', { name: 'Z' })).json().id;
    assert.equal((await t.as(o2u).post(`/orgs/${org2}/runs/${run}/findings/0/explain`, {})).statusCode, 404);
    // quota
    for (let i = 0; i < EXPLAIN_LIMITS.perOrgPerHour + 1; i++) await t.db.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1,$2,'minor','seo','http://127.0.0.1:6831/','m${i}')`, [run, org]);
    let last = 0; for (let i = 1; i <= EXPLAIN_LIMITS.perOrgPerHour + 1; i++) last = (await t.as(u).post(`/orgs/${org}/runs/${run}/findings/${i}/explain`, {})).statusCode;
    assert.equal(last, 429);
  } finally { await t.app.close(); }
  const t2 = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t2.user('o@x.io'); const org = (await t2.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t2.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6831/', maxPages: 1 } })).json();
    const run = (await t2.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json().id;
    await t2.db.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1,$2,'major','x','http://127.0.0.1:6831/','m')`, [run, org]);
    assert.equal((await t2.as(u).post(`/orgs/${org}/runs/${run}/findings/0/explain`, {})).statusCode, 503);
  } finally { await t2.app.close(); }
});

test('API reports carry the org branding (name, watermark, colour)', needsPg, async () => {
  const { Worker } = await import('../src/runs/worker.js'); const { inProcessExecutor } = await import('../src/runs/executors.js');
  const { readFileSync } = await import('node:fs'); const http = await import('node:http');
  const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(q.url === '/openapi.json' ? JSON.stringify({ openapi: '3.0.3', info: { title: 'Tiny', version: '1' }, paths: { '/ping': { get: { responses: { 200: { description: 'ok' } } } } } }) : '{"ok":true}'); }).listen(6851, '127.0.0.1');
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t.user('o@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    await t.as(u).put(`/orgs/${org}/branding`, { name: 'Acme Corp', watermark: 'ACME-ONLY', color: '#123456' });
    const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'k' })).json(); const kh = { authorization: 'Bearer ' + (key.key ?? key.token), 'content-type': 'application/json' };
    const spec = (await t.app.inject({ method: 'POST', url: '/v1/api-specs', headers: kh, payload: { name: 'Tiny', spec: await (await fetch('http://127.0.0.1:6851/openapi.json')).text() } })).json();
    const run = (await t.app.inject({ method: 'POST', url: '/v1/runs', headers: kh, payload: { kind: 'api', url: 'http://127.0.0.1:6851', specId: spec.id, identities: [] } })).json().id;
    await new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true, apiGuard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] } as any }).runOnce();
    const html = readFileSync(`${t.outRoot}/${run}/TestPilot-report.html`, 'utf8');
    assert.ok(html.includes('Acme Corp · TestPilot') && html.includes('ACME-ONLY') && html.includes('#123456'), 'branding in API report');
  } finally { await t.app.close(); srv.close(); }
});
