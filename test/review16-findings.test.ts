/** Round 16 (Phase 3 review): replays, fork floods, untrusted previews/baselines, off-thread diffs, wait cap, old baseline files. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { diffPngOffThread } from '../src/visual/diff-thread.js';
import { compareWithBaseline, decide } from '../src/visual/compare.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SECRET = 'webhook-secret-0123456789abcdef';
let gh: http.Server;
before(async () => { gh = http.createServer((q, s) => { q.resume(); q.on('end', () => { s.setHeader('content-type', 'application/json');
  if (q.url!.startsWith('/app/')) return s.end('{"token":"ghs_t"}');
  if (q.url === '/repos/acme/web') return s.end('{"id":77,"full_name":"acme/web"}');
  if (q.url!.includes('testpilot.json')) return s.end(JSON.stringify({ content: Buffer.from(JSON.stringify({ project: (globalThis as any).PID })).toString('base64') }));
  s.end('{"id":1}'); }); }); await new Promise<void>(r => gh.listen(6082, '127.0.0.1', r)); });
after(() => gh.close());

async function setup() {
  const txt = new Map<string, string[]>(); const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const t = await platform({ guard, domainDeps: { guard, resolveTxt: async (n: string) => { const v = txt.get(n); if (!v) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return v.map(x => [x]); } }, github: { appId: '1', privateKey, webhookSecret: SECRET, api: 'http://127.0.0.1:6082' } } as any);
  const u = await t.user('o@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
  const d = (await t.as(u).post(`/orgs/${org}/domains`, { host: 'shop.test', includeSubdomains: true })).json();
  txt.set('_testpilot-verify.shop.test', [d.instructions.dns.value]); await t.as(u).post(`/orgs/${org}/domains/${d.id}/verify`);
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W',$2) returning id`, [org, { url: 'https://shop.test/', maxPages: 1, aggressive: true, auth: { loginUrl: 'https://shop.test/l', otp: 'none', identifier: 'qa@shop.test' } }])).rows[0].id;
  (globalThis as any).PID = pid;
  await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 5 });
  const hook = (event: string, payload: unknown, delivery: string) => { const raw = JSON.stringify(payload);
    return t.app.inject({ method: 'POST', url: '/github/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex') } }); };
  return { t, u, org, pid, hook };
}
const pr = (sha: string, num = 9, head = 'acme/web') => ({ action: 'synchronize', repository: { id: 77, full_name: 'acme/web' }, pull_request: { number: num, head: { sha: sha.repeat(40), repo: { full_name: head } } } });
const runs = async (t: any) => (await t.db.query(`select status, config, github from runs order by created_at, id`)).rows;

test('#1 a captured webhook replayed with new delivery ids (even at once) starts nothing new', needsPg, async () => {
  const { t, hook } = await setup();
  await hook('pull_request', pr('a'), 'd1');
  await Promise.all([1, 2, 3, 4].map(i => hook('pull_request', pr('a'), 'replay-' + i)));
  assert.equal((await runs(t)).length, 1);
});

test('#2 a new push supersedes the PR\'s older run; fork runs are capped so the org keeps its quota', needsPg, async () => {
  const { t, u, org, pid, hook } = await setup();
  await hook('pull_request', pr('a'), 'p1'); await hook('pull_request', pr('b'), 'p2');
  const st = async (c: string) => (await t.db.query(`select status from runs where github->>'sha' = $1`, [c.repeat(40)])).rows[0].status;
  assert.deepEqual([await st('a'), await st('b')], ['cancelled', 'queued']);
  for (let i = 0; i < 6; i++) await hook('pull_request', pr(String.fromCharCode(99 + i), 100 + i, 'mallory/web'), 'f' + i);
  assert.equal((await runs(t)).filter((r: any) => r.github?.fork && r.status === 'queued').length, 2);
  assert.equal((await t.as(u).post(`/orgs/${org}/projects/${pid}/runs`)).statusCode, 202, 'the owner can still run');
});

test('#4 previews are untrusted even on a verified domain: read-only, no login', needsPg, async () => {
  const { t, hook } = await setup();
  await hook('deployment_status', { repository: { id: 77, full_name: 'acme/web' }, deployment: { sha: 'e'.repeat(40) }, deployment_status: { state: 'success', environment_url: 'https://pr-1.preview.shop.test/' } }, 'dp1');
  const r = (await runs(t))[0];
  assert.equal(r.config.aggressive, false); assert.equal(r.config.auth, undefined); assert.equal(r.config.untrusted, true);
});

test('#6 an untrusted run never seeds the baseline and its changes can\'t be accepted; #7 replaced baseline images are deleted', needsPg, async () => {
  const { t, u, org, pid } = await setup();
  const png = (red: boolean) => { const p = new PNG({ width: 50, height: 50 }); for (let i = 0; i < 2500; i++) p.data.set(red && i < 400 ? [255, 0, 0, 255] : [255, 255, 255, 255], i * 4); return PNG.sync.write(p); };
  const mkRun = async (untrusted: boolean, red: boolean) => {
    const id = (await t.db.query(`insert into runs (org_id, project_id, target_url, config, status, finished_at, summary) values ($1,$2,'https://shop.test/',$3,'passed',now(),$4) returning id`,
      [org, pid, { url: 'https://shop.test/', untrusted }, { pagesVisited: ['https://shop.test/'], visualShots: [{ key: 'desktop /', file: 'visual/0123456789abcdef01234567.png' }] }])).rows[0].id;
    mkdirSync(join(t.outRoot, id, 'visual'), { recursive: true }); writeFileSync(join(t.outRoot, id, 'visual/0123456789abcdef01234567.png'), png(red)); return id;
  };
  const fork = await mkRun(true, false);
  assert.equal(await compareWithBaseline(t.db, t.outRoot, fork, org, pid), 'no-baseline');
  assert.equal((await t.db.query('select count(*)::int n from baseline_items')).rows[0].n, 0, 'fork run did not seed');
  await compareWithBaseline(t.db, t.outRoot, await mkRun(false, false), org, pid);
  const oldFile = (await t.db.query(`select file from baseline_items where key = 'desktop /'`)).rows[0].file;
  const fork2 = await mkRun(true, true); await compareWithBaseline(t.db, t.outRoot, fork2, org, pid);
  assert.equal(await decide(t.db, t.outRoot, org, fork2, 'desktop /', u.id, 'accepted'), 'untrusted_run');
  const own = await mkRun(false, true); assert.equal(await compareWithBaseline(t.db, t.outRoot, own, org, pid), 'regressions');
  assert.equal(await decide(t.db, t.outRoot, org, own, 'desktop /', u.id, 'accepted'), 'ok');
  assert.ok(!existsSync(join(t.outRoot, 'baselines', pid, oldFile)), 'old baseline image removed');
});

test('#3 a huge noisy diff runs off the main thread (event loop stays responsive)', async () => {
  const noisy = () => { const p = new PNG({ width: 1920, height: 4000 }); for (let i = 0; i < p.data.length; i++) p.data[i] = Math.random() * 255; return PNG.sync.write(p); };
  const a = noisy(), b = noisy();
  let maxLag = 0, last = Date.now(); const tick = setInterval(() => { maxLag = Math.max(maxLag, Date.now() - last - 20); last = Date.now(); }, 20);
  const r = await diffPngOffThread(a, b); clearInterval(tick);
  assert.equal(r.status, 'changed'); assert.ok(maxLag < 400, `event loop blocked ${maxLag} ms`);
  await assert.rejects(diffPngOffThread(a, b, 5), /too long/);
});

test('#5 one key can hold at most 5 waiting requests; extra ones answer at once', needsPg, async () => {
  const { t, u, org, pid } = await setup();
  const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'k' })).json().key;
  const id = (await t.as(u).post(`/orgs/${org}/projects/${pid}/runs`)).json().id;
  const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 20 }, async () => { const s = Date.now(); await t.app.inject({ method: 'GET', url: `/v1/runs/${id}?wait=3`, headers: { authorization: `Bearer ${key}` } }); return Date.now() - s; }));
  assert.equal(rs.filter(ms => ms >= 2500).length, 5, JSON.stringify(rs)); assert.ok(Date.now() - t0 < 6000);
});

test('round 17: a burst of 12 webhooks is fully handled without exhausting the pool; a failed delivery can be redelivered', needsPg, async () => {
  const { t, u, org, hook } = await setup();
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => hook('pull_request', pr('0123456789ab'[i], 200 + i), 'burst-' + i)));
  assert.ok(rs.every(r => r.statusCode === 200 || r.statusCode === 429), 'no 5xx (429 = plan queue limit)');
  assert.equal((await runs(t)).length, rs.filter(r => r.statusCode === 200).length);
  await t.db.query(`update runs set status = 'passed', finished_at = now()`);   // free the queue for the redelivery check
  const dom = (await t.as(u).get(`/orgs/${org}/domains`)).json()[0];
  await t.db.query(`update domains set verified_at = null where id = $1`, [dom.id]);           // the aggressive project now fails to start
  assert.equal((await hook('pull_request', pr('c', 300), 'redeliver-me')).statusCode, 403);
  await t.db.query(`update domains set verified_at = now(), last_checked_at = now() where id = $1`, [dom.id]);
  assert.match(String((await hook('pull_request', pr('c', 300), 'redeliver-me')).json().status), /^run /, 'GitHub\'s redelivery works');
});

test('round 17: the 2-untrusted-runs cap holds across several linked repos of one org', needsPg, async () => {
  const { t, org, hook } = await setup();
  const pid2 = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W2',$2) returning id`, [org, { url: 'https://shop.test/' }])).rows[0].id;
  await t.db.query(`insert into repo_links (repo_id, repo_full_name, installation_id, project_id, org_id) values (88, 'acme/api', 5, $1, $2)`, [pid2, org]);
  const forkOf = (repo: number, name: string, c: string, n: number) => ({ action: 'opened', repository: { id: repo, full_name: name }, pull_request: { number: n, head: { sha: c.repeat(40), repo: { full_name: 'mallory/x' } } } });
  await Promise.all(Array.from({ length: 8 }, (_, i) => hook('pull_request', forkOf(i % 2 ? 77 : 88, i % 2 ? 'acme/web' : 'acme/api', String.fromCharCode(97 + i), 400 + i), 'fc-' + i)));
  assert.ok((await runs(t)).filter((r: any) => r.github?.fork && r.status === 'queued').length <= 2);
});

test('round 17: an untrusted run with no baseline is never green (GitHub status pending; CI exit 2)', needsPg, async () => {
  const { t, org, hook } = await setup();
  await hook('pull_request', pr('d', 500, 'mallory/web'), 'nb1');
  const id = (await t.db.query(`select id from runs limit 1`)).rows[0].id;
  await t.db.query(`update runs set status = 'passed', verdict = 'no-baseline', finished_at = now(), secrets_enc = null where id = $1`, [id]);
  const calls: any[] = []; const orig = (t.github as any).call.bind(t.github); (t.github as any).call = async (...a: any[]) => { calls.push(a); return orig(...a); };
  await t.github!.report(id, org);
  assert.equal(calls.find(c => /statuses/.test(c[1]))[2].state, 'pending');
});

test('round 18: a cancelled run (or one with no verdict) never reports green to GitHub', needsPg, async () => {
  const { t, org, hook } = await setup();
  await hook('pull_request', pr('e', 600), 'cx1');
  const id = (await t.db.query(`select id from runs limit 1`)).rows[0].id;
  const calls: any[] = []; const orig = (t.github as any).call.bind(t.github); (t.github as any).call = async (...a: any[]) => { calls.push(a); return orig(...a); };
  for (const [status, verdict] of [['cancelled', null], ['passed', null]]) {
    calls.length = 0;
    await t.db.query(`update runs set status = $2, verdict = $3, finished_at = now(), secrets_enc = null where id = $1`, [id, status, verdict]);
    await t.github!.report(id, org);
    assert.equal(calls.find(c => /statuses/.test(c[1]))[2].state, 'error', `${status}/${verdict}`);
  }
});
