/** Phase 1 steps 1-3: one scheduler per job, global queue cap (exact under concurrency), pool settings. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg, freshDb } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { runExclusive } from '../src/platform/scheduler.js';
import { poolSettings } from '../src/db/db.js';

test('scheduler: a job runs on one instance at a time', needsPg, async () => {
  const db = await freshDb({ migrate: true }); let n = 0;
  const job = () => runExclusive(db, 'reaper', async () => { n++; await new Promise(r => setTimeout(r, 300)); return n; });
  const rs = await Promise.all([job(), job(), job()]);
  assert.deepEqual(rs.map(r => r.ran).sort(), [false, false, true]); assert.equal(n, 1);
  assert.equal((await job()).ran, true, 'lock released after the job');
  assert.equal((await runExclusive(db, 'retention', async () => 1)).ran, true, 'different jobs are independent');
  await assert.rejects(runExclusive(db, 'x', async () => { throw new Error('boom'); }), /boom/);
  assert.equal((await runExclusive(db, 'x', async () => 1)).ran, true, 'released after an error');
});

test('queue: total waiting runs across orgs never exceed the cap, even with concurrent submits; 429 says when to retry', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true, maxQueuedTotal: 5 } as any);
  try {
    const orgs: Array<{ u: any; org: string }> = [];
    for (let i = 0; i < 4; i++) { const u = await t.user(`q${i}@x.io`); orgs.push({ u, org: (await t.as(u).post('/orgs', { name: 'O' + i })).json().id }); }
    const rs = await Promise.all(orgs.flatMap(o => [1, 2, 3].map(() => t.as(o.u).post(`/orgs/${o.org}/runs`, { url: 'http://127.0.0.1:6570/', maxPages: 1 }))));
    const codes = rs.map(r => r.statusCode); assert.equal(codes.filter(c => c === 202 || c === 200 || c === 201).length, 5, codes.join(','));
    const full = rs.find(r => r.statusCode === 429)!; assert.equal(full.json().error, 'queue_full'); assert.equal(full.headers['retry-after'], '60');
    assert.equal((await t.db.query(`SELECT count(*)::int n FROM runs WHERE status = 'queued'`)).rows[0].n, 5);
  } finally { await t.app.close(); }
});

test('pool settings: defaults, env overrides, invalid values refused', () => {
  assert.deepEqual(poolSettings({}), { max: 10, statementTimeoutMs: 15000 });
  assert.deepEqual(poolSettings({ TP_DB_POOL_MAX: '25', TP_DB_STATEMENT_TIMEOUT_MS: '30000' }), { max: 25, statementTimeoutMs: 30000 });
  for (const bad of [{ TP_DB_POOL_MAX: '0' }, { TP_DB_POOL_MAX: '5.5' }, { TP_DB_POOL_MAX: 'lots' }, { TP_DB_STATEMENT_TIMEOUT_MS: '10' }]) assert.throws(() => poolSettings(bad), /must be a whole number/);
});

test('graceful shutdown: a run finishing within the grace period completes; one past it is cancelled, not error, not re-queued', needsPg, async () => {
  const { Worker } = await import('../src/runs/worker.js');
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t.user('g@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const slow = (ms: number) => (async (_c: any, run: any, ctx: any) => { await new Promise((res, rej) => { const k = setTimeout(res, ms); ctx.signal.addEventListener('abort', () => { clearTimeout(k); rej(ctx.signal.reason); }); });
      return { ...run, status: 'passed', findings: [], pagesVisited: [], requests: [], steps: [] }; }) as any;
    const runOf = async () => (await t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:6571/', maxPages: 1 })).json().id;
    const status = async (id: string) => (await t.db.query(`SELECT status, error, attempts FROM runs WHERE id = $1`, [id])).rows[0];
    let id = await runOf(); let w = new Worker(t.db, t.secretBox, { executor: slow(400), outRoot: t.outRoot, heartbeatMs: 50 });
    void w.loop(50); await new Promise(r => setTimeout(r, 150)); await w.stop(5000);
    assert.equal((await status(id)).status, 'passed', 'finished inside the grace period');
    id = await runOf(); w = new Worker(t.db, t.secretBox, { executor: slow(60_000), outRoot: t.outRoot, heartbeatMs: 50 });
    void w.loop(50); await new Promise(r => setTimeout(r, 150)); const t0 = Date.now(); await w.stop(300);
    assert.ok(Date.now() - t0 < 5000, 'stop is bounded');
    const s = await status(id); assert.equal(s.status, 'cancelled'); assert.equal(s.attempts, 1);
    const w2 = new Worker(t.db, t.secretBox, { executor: slow(1), outRoot: t.outRoot, heartbeatMs: 50 }); assert.equal(await w2.runOnce(), false, 'not re-queued');
  } finally { await t.app.close(); }
});

test('health: /healthz and /readyz; metrics need the token, show counts only, never run data', needsPg, async () => {
  const token = 'metrics-token-0123456789abcdef';
  const t = await platform({ allowPrivateTargets: true, metricsToken: token } as any);
  const off = await platform({ allowPrivateTargets: true } as any);
  try {
    assert.deepEqual((await t.app.inject({ url: '/healthz' })).json(), { ok: true });
    assert.equal((await t.app.inject({ url: '/readyz' })).statusCode, 200);
    const u = await t.user('secret-user@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    await t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:6572/private-path?token=abc', maxPages: 1 });
    assert.equal((await t.app.inject({ url: '/internal/metrics' })).statusCode, 401);
    assert.equal((await t.app.inject({ url: '/internal/metrics', headers: { authorization: 'Bearer wrong-token-0123456789abcdef' } })).statusCode, 401);
    assert.equal((await t.as(u).get('/internal/metrics')).statusCode, 401, 'a logged-in user is not enough');
    const m = await t.app.inject({ url: '/internal/metrics', headers: { authorization: 'Bearer ' + token } }); assert.equal(m.statusCode, 200);
    const j = m.json(); assert.equal(j.queue.queued, 1); assert.equal(typeof j.db.latencyMs, 'number'); assert.equal(j.recorderSessions, 0);
    assert.ok(!/secret-user|private-path|token=abc|127\.0\.0\.1/.test(m.body), 'no emails, URLs or run data');
    assert.equal((await off.app.inject({ url: '/internal/metrics', headers: { authorization: 'Bearer ' + token } })).statusCode, 404, 'off without a token');
    await t.db.end(); assert.equal((await t.app.inject({ url: '/readyz' })).statusCode, 503, 'not ready without the database');
  } finally { await t.app.close().catch(() => {}); await off.app.close(); }
});

test('load: 3 workers, 6 orgs, 60 runs: each runs once, per-org limit holds, queue drains', needsPg, async () => {
  const { runLoad } = await import('../scripts/loadtest.js');
  const db = await freshDb({ migrate: true });
  const r = await runLoad(db, { workers: 3, orgs: 6, runs: 60, perOrg: 2, minMs: 5, maxMs: 30 });
  assert.equal(r.executedOnce, true, JSON.stringify(r)); assert.equal(r.duplicates, 0);
  assert.ok(r.maxRunningPerOrg <= 2, JSON.stringify(r)); assert.deepEqual(r.statuses, { passed: 60 });
});

test('per-person cap: runs a user starts across all their orgs (directly or with their API keys) are capped', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true, maxActivePerUser: 3 } as any);
  try {
    const u = await t.user('cap@x.io'); const ok = (r: any) => r.statusCode >= 200 && r.statusCode < 300;
    const o1 = (await t.as(u).post('/orgs', { name: 'A' })).json().id, o2 = (await t.as(u).post('/orgs', { name: 'B' })).json().id, o3 = (await t.as(u).post('/orgs', { name: 'C' })).json().id;
    const run = (org: string) => t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:6573/', maxPages: 1 });
    assert.ok(ok(await run(o1))); assert.ok(ok(await run(o2)));
    const key = (await t.as(u).post(`/orgs/${o3}/keys`, { name: 'ci' })).json().key;
    const viaKey = () => t.app.inject({ method: 'POST', url: '/v1/runs', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, payload: { url: 'http://127.0.0.1:6573/', maxPages: 1 } });
    assert.ok(ok(await viaKey()), 'third run, via the API key');
    const r4 = await viaKey(); assert.equal(r4.statusCode, 429); assert.match(r4.json().message, /per person/);
    assert.equal((await run(o1)).statusCode, 429, 'directly too');
    const other = await t.user('other@x.io'); const oo = (await t.as(other).post('/orgs', { name: 'D' })).json().id;
    assert.ok(ok(await t.as(other).post(`/orgs/${oo}/runs`, { url: 'http://127.0.0.1:6573/', maxPages: 1 })), 'other people are unaffected');
  } finally { await t.app.close(); }
});

test('shutdown during a claim: stop() waits for it, and a run claimed after stopping goes back to the queue unstarted', needsPg, async () => {
  const { Worker } = await import('../src/runs/worker.js');
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t.user('s2@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const id = (await t.as(u).post(`/orgs/${org}/runs`, { url: 'http://127.0.0.1:6574/', maxPages: 1 })).json().id;
    let started = 0;
    const w = new Worker(t.db, t.secretBox, { executor: (async (_c: any, run: any) => { started++; return { ...run, status: 'passed', findings: [], pagesVisited: [], requests: [], steps: [] }; }) as any, outRoot: t.outRoot, heartbeatMs: 50 });
    void w.loop(50); await w.stop(5000); await new Promise(r => setTimeout(r, 300));
    const s = (await t.db.query(`SELECT status, worker_id, started_at FROM runs WHERE id = $1`, [id])).rows[0];
    assert.equal(started, 0, 'nothing started after stop()'); assert.deepEqual([s.status, s.worker_id, s.started_at], ['queued', null, null]);
    const w2 = new Worker(t.db, t.secretBox, { executor: (async (_c: any, run: any) => { started++; return { ...run, status: 'passed', findings: [], pagesVisited: [], requests: [], steps: [] }; }) as any, outRoot: t.outRoot, heartbeatMs: 50 });
    assert.equal(await w2.runOnce(), true); assert.equal(started, 1, 'another worker runs it once');
  } finally { await t.app.close(); }
});

test('metrics queries use indexes, not a full scan of runs', needsPg, async () => {
  const db = await freshDb({ migrate: true });
  const org = (await db.query(`INSERT INTO orgs (name) VALUES ('m') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO runs (org_id, target_url, config, status, created_at, started_at, finished_at)
    SELECT $1, 'https://x.test/', '{}', 'passed', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days' FROM generate_series(1, 20000)`, [org]);
  await db.query('ANALYZE runs');
  for (const where of [`status IN ('queued', 'running')`, `finished_at IS NOT NULL AND finished_at > now() - interval '1 hour'`, `started_at IS NOT NULL AND started_at > now() - interval '1 hour'`]) {
    const plan = (await db.query(`EXPLAIN SELECT count(*) FROM runs WHERE ${where}`)).rows.map(r => r['QUERY PLAN']).join('\n');
    assert.ok(!/Seq Scan on runs/.test(plan), where + '\n' + plan);
  }
  const { collectMetrics } = await import('../src/platform/metrics.js');
  const m = await collectMetrics(db); assert.equal(m.runs1h.passed, 0); assert.equal(m.queue.queued, 0);
});
