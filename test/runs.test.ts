/** Phase 2A step 6: persistent runs, queue, workers, crash recovery, files, retention. Real Postgres + HTTP layer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync, symlinkSync, existsSync, utimesSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { needsPg } from './helpers/pg.js';
import { platform, type As } from './helpers/platform.js';
import { Worker, reapStaleRuns, type Executor } from '../src/runs/worker.js';
import { inProcessExecutor } from '../src/runs/executors.js';
import { retentionSweep } from '../src/platform/scheduler.js';
import { createDb } from '../src/db/db.js';
import { trackPool } from './helpers/pg.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

type P = Awaited<ReturnType<typeof platform>>;
const PUBLIC = '127.0.0.2';
const txt = new Map<string, string[]>();
const guard = { lookupFn: async (_h: string) => [PUBLIC], treatAsPublic: [PUBLIC] };
const deps = { guard, domainDeps: { resolveTxt: async (n: string) => { const v = txt.get(n); if (!v) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return v.map(x => [x]); }, guard } };

/** A fake engine: records what it was given, writes files, returns a result. */
function fakeExecutor(opts: { delayMs?: number; gate?: Promise<void>; throws?: string; findings?: any[]; extra?: (dir: string) => void } = {}) {
  const calls: Array<{ id: string; cfg: any }> = [];
  const ex: Executor = async (cfg, run, ctx) => {
    calls.push({ id: run.id, cfg });
    if (opts.gate) await opts.gate;
    if (opts.delayMs) await new Promise((r, j) => { const t = setTimeout(r, opts.delayMs); ctx.signal.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); }); });
    if (opts.throws) throw new Error(opts.throws);
    const dir = join(ctx.outRoot, run.id); mkdirSync(join(dir, 'screenshots'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), '# Report\n<script>alert(1)</script>');
    writeFileSync(join(dir, 'screenshots', 'page-1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    opts.extra?.(dir);
    return { ...run, status: 'failed', pagesVisited: [cfg.url], findings: opts.findings ?? [{ type: 'http-error', severity: 'major', url: cfg.url, message: 'GET /x returned 500' }], requests: [], steps: [], artifacts: [], finishedAt: new Date().toISOString() };
  };
  return { ex, calls };
}
async function setup(extra: any = {}) {
  const t = await platform({ ...deps, ...extra });
  const ann = await t.user('ann@x.io'); const org = (await t.as(ann).post('/orgs', { name: 'Acme' })).json().id as string;
  const key = (await t.as(ann).post(`/orgs/${org}/keys`, { name: 'CI' })).json().key as string;
  const worker = (ex: Executor, o: any = {}) => new Worker(t.db, t.secretBox, { executor: ex, outRoot: t.outRoot, heartbeatMs: 50, ...o });
  const api = (method: string, url: string, payload?: any, k = key) => t.app.inject({ method: method as any, url, payload, headers: { authorization: `Bearer ${k}`, ...(payload ? { 'content-type': 'application/json' } : {}) } });
  return { t, ann, org, key, worker, api };
}
const row = async (t: P, id: string) => (await t.db.query('select * from runs where id = $1', [id])).rows[0];

// ---------- works ----------
test('submit (dashboard and API key) -> worker runs it -> results, findings, files stored; credentials reach the engine and are then wiped', needsPg, async () => {
  const { t, ann, org, worker, api } = await setup();
  const s = await t.as(ann).post(`/orgs/${org}/runs`, { url: 'https://shop.example.io/', auth: { loginUrl: 'https://shop.example.io/login', identifier: 'qa@shop.io', password: 'S3cret-Pass!' } });
  assert.equal(s.statusCode, 202, s.body); const id = s.json().id;
  const k = await api('POST', '/v1/runs', { url: 'https://shop.example.io/' }); assert.equal(k.statusCode, 202, k.body);
  const r0 = await row(t, id); assert.equal(r0.status, 'queued'); assert.ok(r0.secrets_enc); assert.ok(!r0.secrets_enc.toString('latin1').includes('S3cret'), 'stored encrypted');
  assert.equal(JSON.stringify(r0.config).includes('S3cret'), false, 'config has no secrets');
  const f = fakeExecutor(); const w = worker(f.ex);
  assert.equal(await w.runOnce(), true); assert.equal(await w.runOnce(), true); assert.equal(await w.runOnce(), false);
  assert.equal(f.calls.find(c => c.id === id)!.cfg.auth.password, 'S3cret-Pass!', 'engine got the decrypted password');
  assert.equal(f.calls[0].cfg.allowPrivate, false); assert.equal(f.calls[0].cfg.knowledgeDir, '/nonexistent');
  const r1 = await row(t, id); assert.equal(r1.status, 'failed'); assert.equal(r1.secrets_enc, null, 'credentials wiped at the end');
  const d = (await t.as(ann).get(`/orgs/${org}/runs/${id}`)).json();
  assert.equal(d.findings[0].message, 'GET /x returned 500'); assert.deepEqual(d.files.map((x: any) => x.name), ['TestPilot-report.html', 'TestPilot-report.pdf', 'report.md', 'screenshots/page-1.png']);
  const dl = await t.as(ann).get(`/orgs/${org}/runs/${id}/files/report.md`);
  assert.equal(dl.statusCode, 200); assert.match(dl.body, /# Report/);
  assert.equal(dl.headers['content-disposition'], 'attachment'); assert.match(String(dl.headers['content-security-policy']), /sandbox/); assert.match(String(dl.headers['content-type']), /text\/markdown/);
  assert.equal((await api('GET', `/v1/runs/${k.json().id}/files/screenshots/page-1.png`)).headers['content-type'], 'image/png');
  assert.equal((await api('GET', '/v1/runs')).json().length, 2);
});

test('end-to-end with the REAL engine (in-process): a local site is crawled and its report downloaded', { ...needsPg, ...nonRoot }, async () => {
  const site = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(q.url === '/' ? '<h1>Home</h1><a href="/about">About</a>' : '<h1>About</h1>'); });
  await new Promise<void>(r => site.listen(5961, '127.0.0.1', r));
  try {
    const { t, org, api } = await setup({ allowPrivateTargets: true, guard: undefined, domainDeps: undefined });
    const { id } = (await api('POST', '/v1/runs', { url: 'http://127.0.0.1:5961/', maxPages: 2 })).json();
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
    assert.equal(await w.runOnce(), true);
    const d = (await api('GET', `/v1/runs/${id}`)).json();
    assert.equal(d.status, 'passed', JSON.stringify(d));
    assert.ok(d.summary.pagesVisited.length >= 2);
    assert.match((await api('GET', `/v1/runs/${id}/files/report.md`)).body, /127\.0\.0\.1:5961/);
    assert.ok(org);
  } finally { site.closeAllConnections(); site.close(); }
});

// ---------- fails honestly ----------
test('bad submissions get clear 400s; private/internal targets refused; engine errors end as status "error" with the reason', needsPg, async () => {
  const { t, org, ann, worker, api } = await setup({ guard: undefined });
  for (const body of [{}, { url: 'not a url' }, { url: 'https://a.io', maxPages: 1000 }, { url: 'https://a.io', evil: true }, { url: 'https://a.io', auth: { loginUrl: 'https://a.io/l', otp: 'sms' } },
    { url: 'https://a.io', auth: { loginUrl: 'https://a.io/l', otp: 'totp' } }, { url: 'https://a.io', auth: { loginUrl: 'https://a.io/l', successUrlPattern: '([' } }, { url: 'ftp://a.io/' }])
    assert.equal((await api('POST', '/v1/runs', body)).statusCode, 400, JSON.stringify(body));
  for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'http://localhost:5432/'])
    assert.equal((await api('POST', '/v1/runs', { url })).json().error, 'url_not_allowed', url);
  const local = await setup();
  const a = (await local.api('POST', '/v1/runs', { url: 'https://boom.io/' })).json().id;
  await local.worker(fakeExecutor({ throws: 'Chrome failed to start' }).ex).runOnce();
  const r = await row(local.t, a); assert.equal(r.status, 'error'); assert.match(r.error, /Chrome failed to start/); assert.equal(r.secrets_enc, null);
  const b = (await local.api('POST', '/v1/runs', { url: 'https://mail.io/', auth: { loginUrl: 'https://mail.io/login', otp: 'email' } })).json().id;
  await local.worker(fakeExecutor().ex).runOnce();
  assert.match((await row(local.t, b)).error, /hosted inbox/);
  assert.ok(org && ann && t && worker);
});

// ---------- can't be abused ----------
test('active tests need a VERIFIED domain (403 otherwise); OTP replays are skipped on unverified sites', needsPg, async () => {
  const { t, ann, org, api } = await setup();
  for (const f of ['aggressive', 'apiFuzz', 'formValidation', 'insecureTls']) {
    const r = await api('POST', '/v1/runs', { url: 'https://unverified.io/', [f]: true });
    assert.equal(r.statusCode, 403, f); assert.equal(r.json().error, 'domain_not_verified');
  }
  const ro = await api('POST', '/v1/runs', { url: 'https://unverified.io/', auth: { loginUrl: 'https://unverified.io/login' } });
  assert.deepEqual(ro.json().skipped, ['otpSecurity']); assert.equal((await row(t, ro.json().id)).config.otpSecurity, false);
  const d = (await t.as(ann).post(`/orgs/${org}/domains`, { host: 'verified.io' })).json();
  txt.set('_testpilot-verify.verified.io', [d.instructions.dns.value]);
  await t.as(ann).post(`/orgs/${org}/domains/${d.id}/verify`);
  const ok = await api('POST', '/v1/runs', { url: 'https://verified.io/', aggressive: true, auth: { loginUrl: 'https://verified.io/login' } });
  assert.equal(ok.statusCode, 202, ok.body); assert.equal(ok.json().skipped, undefined);
  assert.equal((await api('POST', '/v1/runs', { url: 'https://verified.io/', aggressive: true, auth: { loginUrl: 'https://other.io/login' } })).statusCode, 403, 'login on another site');
});

test('ISOLATION: org A (session or key) can\'t read, list, cancel, delete or download org B\'s runs', needsPg, async () => {
  const B = await setup();
  const { id } = (await B.api('POST', '/v1/runs', { url: 'https://b.io/' })).json();
  await B.worker(fakeExecutor().ex).runOnce();
  const { id: queued } = (await B.api('POST', '/v1/runs', { url: 'https://b2.io/' })).json();
  const t = B.t;
  const a = await t.user('a@x.io'); const A = (await t.as(a).post('/orgs', { name: 'A' })).json().id;
  const ka = (await t.as(a).post(`/orgs/${A}/keys`, { name: 'k' })).json().key;
  const reqs = [
    t.as(a).get(`/orgs/${B.org}/runs`), t.as(a).get(`/orgs/${B.org}/runs/${id}`), t.as(a).post(`/orgs/${B.org}/runs`, { url: 'https://x.io/' }),
    t.as(a).get(`/orgs/${A}/runs/${id}`), t.as(a).get(`/orgs/${A}/runs/${id}/files/report.md`), t.as(a).post(`/orgs/${A}/runs/${queued}/cancel`), t.as(a).del(`/orgs/${A}/runs/${id}`),
    B.api('GET', `/v1/runs/${id}`, undefined, ka), B.api('GET', `/v1/runs/${id}/files/report.md`, undefined, ka), B.api('POST', `/v1/runs/${queued}/cancel`, undefined, ka), B.api('DELETE', `/v1/runs/${id}`, undefined, ka),
    B.api('GET', `/v1/runs/../runs/${id}`, undefined, ka), B.api('GET', `/v1/runs/not-a-uuid`, undefined, ka),
  ];
  for (const r of await Promise.all(reqs)) assert.equal(r.statusCode, 404, `${r.statusCode} ${r.body}`);
  assert.deepEqual((await B.api('GET', '/v1/runs', undefined, ka)).json(), [], 'A sees none of B\'s runs');
  assert.equal((await row(t, queued)).status, 'queued'); assert.ok(await row(t, id), 'B\'s runs untouched');
});

test('credentials can\'t be moved between runs (encryption is bound to the run id)', needsPg, async () => {
  const { t, api } = await setup();
  const a = (await api('POST', '/v1/runs', { url: 'https://a.io/', auth: { loginUrl: 'https://a.io/l', password: 'victim-password-1' } })).json().id;
  const b = (await api('POST', '/v1/runs', { url: 'https://evil.io/', auth: { loginUrl: 'https://evil.io/l', password: 'x-password-22' } })).json().id;
  await t.db.query('update runs set secrets_enc = (select secrets_enc from runs where id = $1) where id = $2', [a, b]);
  assert.throws(() => t.secretBox.open(b, (async () => 0) as any));
  const blob = (await row(t, b)).secrets_enc; assert.throws(() => t.secretBox.open(b, blob), /auth|unable|Unsupported/i);
  assert.equal(t.secretBox.open(a, blob).password, 'victim-password-1');
});

test('files: a planted symlink (compromised worker) is never listed or served; traversal names are 404', needsPg, async () => {
  const { t, api } = await setup();
  const { id } = (await api('POST', '/v1/runs', { url: 'https://f.io/' })).json();
  await (await setup()).t.db.end().catch(() => {});
  const f = fakeExecutor({ extra: dir => { symlinkSync('/etc/passwd', join(dir, 'passwd.txt')); symlinkSync('/etc', join(dir, 'etcdir')); } });
  const w = new Worker(t.db, t.secretBox, { executor: f.ex, outRoot: t.outRoot, heartbeatMs: 50 }); await w.runOnce();
  const names = (await api('GET', `/v1/runs/${id}`)).json().files.map((x: any) => x.name);
  assert.ok(!names.includes('passwd.txt') && !names.some((n: string) => n.startsWith('etcdir')), JSON.stringify(names));
  await t.db.query(`insert into run_files (run_id, org_id, name, size, content_type) select id, org_id, 'passwd.txt', 1, 'text/plain' from runs where id = $1`, [id]);
  assert.equal((await api('GET', `/v1/runs/${id}/files/passwd.txt`)).statusCode, 404, 'O_NOFOLLOW: even a forged row can\'t serve a symlink');
  // encoded traversal reaches the handler as "../../etc/passwd" and must be refused there
  for (const n of ['../../../etc/passwd', '..%2f..%2fetc%2fpasswd', '%2e%2e/x', '/etc/passwd', 'screenshots%2f..%2f..%2f..%2fetc%2fpasswd'])
    assert.equal((await api('GET', `/v1/runs/${id}/files/${n}`)).statusCode, 404, n);
  // (an un-encoded "screenshots/../report.md" is normalised by HTTP itself to this run's own report.md: fine)
});

test('quota: at most 10 waiting/running runs per org, also under concurrent submissions', needsPg, async () => {
  const { api } = await setup();
  const codes = (await Promise.all(Array.from({ length: 14 }, (_, i) => api('POST', '/v1/runs', { url: `https://q${i}.io/` })))).map(r => r.statusCode);
  assert.equal(codes.filter(c => c === 202).length, 10); assert.equal(codes.filter(c => c === 429).length, 4);
});

// ---------- queue correctness, crashes, cleanup ----------
test('many workers: every run executed exactly once; one org can\'t take every worker', needsPg, async () => {
  const { t, org, api } = await setup();
  for (let i = 0; i < 6; i++) await api('POST', '/v1/runs', { url: `https://m${i}.io/` });
  const b = await t.user('b@x.io'); const B = (await t.as(b).post('/orgs', { name: 'B' })).json().id;
  const kb = (await t.as(b).post(`/orgs/${B}/keys`, { name: 'k' })).json().key;
  const { id: bRun } = (await api('POST', '/v1/runs', { url: 'https://b.io/' }, kb)).json();
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const f = fakeExecutor({ gate });
  const ws = [0, 1, 2].map(() => new Worker(t.db, t.secretBox, { executor: f.ex, outRoot: t.outRoot, heartbeatMs: 50, perOrgRunning: 2 }));
  const first = ws.map(w => w.runOnce());
  await new Promise(r => setTimeout(r, 300));
  assert.ok(f.calls.some(c => c.id === bRun), 'org B got a worker although A queued first');
  assert.equal(f.calls.length, 3);
  release(); await Promise.all(first);
  while (await ws[0].runOnce());
  const ids = f.calls.map(c => c.id); assert.equal(new Set(ids).size, ids.length, 'nobody ran twice'); assert.equal(ids.length, 7);
  assert.ok(org);
});

test('crash: a dead worker\'s run becomes "error" (not retried, credentials wiped); its late result is ignored (fencing)', needsPg, async () => {
  const { t, api } = await setup();
  const { id } = (await api('POST', '/v1/runs', { url: 'https://crash.io/', auth: { loginUrl: 'https://crash.io/l', password: 'pw-crash-1234' } })).json();
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const f = fakeExecutor({ gate });
  const w = new Worker(t.db, t.secretBox, { executor: f.ex, outRoot: t.outRoot, heartbeatMs: 60_000 }); // "dead": no heartbeats
  const p = w.runOnce(); await new Promise(r => setTimeout(r, 200));
  assert.equal(await reapStaleRuns(t.db, { staleMs: 100 }), 1);
  let r = await row(t, id); assert.equal(r.status, 'error'); assert.match(r.error, /worker stopped/); assert.equal(r.secrets_enc, null);
  release(); await p;                                                    // the "dead" worker comes back and finishes
  r = await row(t, id); assert.equal(r.status, 'error', 'late result ignored');
  assert.equal((await t.db.query('select count(*)::int n from findings where run_id = $1', [id])).rows[0].n, 0);
  assert.equal(await new Worker(t.db, t.secretBox, { executor: f.ex, outRoot: t.outRoot }).runOnce(), false, 'not re-queued');
});

test('restart: queued runs survive a full server + worker restart and run once on the new instance', needsPg, async () => {
  const { t, api } = await setup();
  const ids = []; for (let i = 0; i < 3; i++) ids.push((await api('POST', '/v1/runs', { url: `https://r${i}.io/` })).json().id);
  const url = (t.db as any).options.connectionString; await t.app.close();
  const db2 = createDb(url); trackPool(db2);                            // "new process"
  const f = fakeExecutor(); const w = new Worker(db2, t.secretBox, { executor: f.ex, outRoot: t.outRoot });
  while (await w.runOnce());
  assert.deepEqual(f.calls.map(c => c.id).sort(), ids.sort());
});

test('cancel: a queued run never starts; a running run is stopped at its next heartbeat', needsPg, async () => {
  const { t, ann, org, api } = await setup();
  const q = (await api('POST', '/v1/runs', { url: 'https://c1.io/' })).json().id;
  assert.deepEqual((await t.as(ann).post(`/orgs/${org}/runs/${q}/cancel`)).json(), { status: 'cancelled' });
  const f = fakeExecutor({ delayMs: 30_000 }); const w = new Worker(t.db, t.secretBox, { executor: f.ex, outRoot: t.outRoot, heartbeatMs: 50 });
  assert.equal(await w.runOnce(), false, 'cancelled run is not picked up');
  const r = (await api('POST', '/v1/runs', { url: 'https://c2.io/' })).json().id;
  const started = Date.now(); const p = w.runOnce(); await new Promise(x => setTimeout(x, 150));
  assert.deepEqual((await api('POST', `/v1/runs/${r}/cancel`)).json(), { status: 'cancelling' });
  await p; assert.ok(Date.now() - started < 5000, 'stopped quickly');
  const rr = await row(t, r); assert.equal(rr.status, 'cancelled'); assert.equal(rr.secrets_enc, null);
  assert.equal((await api('DELETE', `/v1/runs/${r}`)).statusCode, 204);
});

test('retention: old finished runs and orphan folders are deleted; recent runs, young folders and non-run folders stay', needsPg, async () => {
  const { t, api } = await setup();
  const old = (await api('POST', '/v1/runs', { url: 'https://old.io/' })).json().id; await new Worker(t.db, t.secretBox, { executor: fakeExecutor().ex, outRoot: t.outRoot }).runOnce();
  const fresh = (await api('POST', '/v1/runs', { url: 'https://new.io/' })).json().id; await new Worker(t.db, t.secretBox, { executor: fakeExecutor().ex, outRoot: t.outRoot }).runOnce();
  await t.db.query(`update runs set finished_at = now() - interval '8 days' where id = $1`, [old]);
  const orphan = join(t.outRoot, '11111111-2222-3333-4444-555555555555'); mkdirSync(orphan); const past = Date.now() / 1000 - 3600; utimesSync(orphan, past, past);
  const young = join(t.outRoot, '66666666-2222-3333-4444-555555555555'); mkdirSync(young);
  const other = join(t.outRoot, 'not-a-run'); mkdirSync(other); utimesSync(other, past, past);
  const r = await retentionSweep(t.db, t.outRoot, 7 * 86_400_000);
  assert.deepEqual(r, { deleted: 1, orphans: 1 });
  assert.ok(!existsSync(join(t.outRoot, old))); assert.ok(existsSync(join(t.outRoot, fresh))); assert.ok(!existsSync(orphan)); assert.ok(existsSync(young)); assert.ok(existsSync(other));
  assert.equal(await row(t, old), undefined);
  assert.equal((await retentionSweep(t.db, mkdtempSync(join(tmpdir(), 'tp-empty-')), 1)).orphans, 0);
});
