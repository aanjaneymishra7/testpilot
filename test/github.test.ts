/** Phase 3 step 7: GitHub App against a local stand-in GitHub (JWT verified with the app's public key). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, createVerify, createHmac } from 'node:crypto';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SECRET = 'webhook-secret-0123456789abcdef';
let proof: unknown = null; const calls: Array<{ method: string; path: string; body: any }> = [];
let gh: http.Server;
before(async () => {
  gh = http.createServer((q, s) => { let b = ''; q.on('data', c => b += c); q.on('end', () => {
    const body = b ? JSON.parse(b) : undefined; calls.push({ method: q.method!, path: q.url!, body });
    const send = (code: number, o: unknown) => { s.writeHead(code, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (q.url!.startsWith('/app/installations/')) {
      const [h, p, sig] = String(q.headers.authorization).replace('Bearer ', '').split('.');
      const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url')) && JSON.parse(Buffer.from(p, 'base64url').toString()).iss === '123';
      return ok ? send(201, { token: 'ghs_test' }) : send(401, {});
    }
    if (q.headers.authorization !== 'token ghs_test') return send(401, {});
    if (q.url === '/repos/acme/web') return send(200, { id: 77, full_name: 'acme/web' });
    if (q.url === '/repos/acme/web/contents/.github/testpilot.json') return proof ? send(200, { content: Buffer.from(JSON.stringify(proof)).toString('base64') }) : send(404, {});
    if (q.url!.includes('/comments') && q.method === 'POST') return send(201, { id: 555 });
    send(200, {});
  }); });
  await new Promise<void>(r => gh.listen(6081, '127.0.0.1', r));
});
after(() => gh.close());

async function setup() {
  const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const txt = new Map<string, string[]>();
  const t = await platform({ guard, domainDeps: { guard, resolveTxt: async (n: string) => { const v = txt.get(n); if (!v) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return v.map(x => [x]); } }, github: { appId: '123', privateKey, webhookSecret: SECRET, api: 'http://127.0.0.1:6081' } } as any);
  const u = await t.user('own@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
  const d = (await t.as(u).post(`/orgs/${org}/domains`, { host: 'shop.test' })).json();
  txt.set('_testpilot-verify.shop.test', [d.instructions.dns.value]); await t.as(u).post(`/orgs/${org}/domains/${d.id}/verify`);
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'Web',$2) returning id`,
    [org, { url: 'https://shop.test/', maxPages: 2, aggressive: true, auth: { loginUrl: 'https://shop.test/login', otp: 'none', identifier: 'qa@shop.test' } }])).rows[0].id;
  const hook = (event: string, payload: unknown, delivery: string, secret = SECRET) => { const raw = JSON.stringify(payload);
    return t.app.inject({ method: 'POST', url: '/github/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } }); };
  return { t, u, org, pid, hook };
}
const pr = (over: any = {}) => ({ action: 'opened', repository: { id: 77, full_name: 'acme/web' }, pull_request: { number: 9, head: { sha: 'a'.repeat(40), repo: { full_name: 'acme/web' } } }, ...over });

test('linking needs proof in the repo itself; members and other orgs can\'t link', needsPg, async () => {
  const { t, u, org, pid } = await setup();
  proof = null; assert.equal((await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 42 })).statusCode, 403);
  proof = { project: '00000000-0000-0000-0000-000000000000' }; assert.equal((await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 42 })).statusCode, 403);
  proof = { project: pid }; assert.equal((await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 42 })).statusCode, 200);
  for (const bad of [{ repo: '../x', installationId: 1 }, { repo: 'a/b', installationId: -1 }, {}]) { const r = await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, bad); assert.equal(r.statusCode, 400, JSON.stringify(bad) + ' ' + r.body); }
  const e = await t.user('evil@x.io'); const E = (await t.as(e).post('/orgs', { name: 'E' })).json().id;
  const epid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'X',$2) returning id`, [E, { url: 'https://evil.test/' }])).rows[0].id;
  assert.equal((await t.as(e).post(`/orgs/${E}/projects/${epid}/github`, { repo: 'acme/web', installationId: 42 })).statusCode, 403, 'the repo\'s file names A\'s project, not E\'s');
  assert.equal((await t.as(e).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 42 })).statusCode, 404);
});

test('webhooks: forged or replayed deliveries do nothing; a PR starts a run with a pending status; forks and previews are read-only without login', needsPg, async () => {
  const { t, u, org, pid, hook } = await setup(); proof = { project: pid };
  await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 42 });
  const count = async () => (await t.db.query('select count(*)::int n from runs')).rows[0].n;
  assert.equal((await hook('pull_request', pr(), 'd1', 'wrong-secret-0123456789')).statusCode, 401);
  assert.equal((await t.app.inject({ method: 'POST', url: '/github/webhook', payload: '{}', headers: { 'content-type': 'application/json', 'x-github-delivery': 'd0' } })).statusCode, 401);
  assert.equal(await count(), 0);
  const first = await hook('pull_request', pr(), 'd2'); assert.match(String(first.json().status), /^run /, first.body);
  assert.equal((await hook('pull_request', pr(), 'd2')).json().status, 'duplicate ignored');
  assert.equal(await count(), 1);
  assert.ok(calls.some(c => c.path === `/repos/acme/web/statuses/${'a'.repeat(40)}` && c.body.state === 'pending'), JSON.stringify(calls.map(c => c.method + ' ' + c.path)));
  const bySha = async (c: string) => (await t.db.query(`select target_url, config, github from runs where github->>'sha' = $1`, [c.repeat(40)])).rows[0];
  const own = await bySha('a');
  assert.equal(own.config.auth.identifier, 'qa@shop.test', 'same-repo PR keeps its login');
  await hook('pull_request', pr({ action: 'synchronize', pull_request: { number: 10, head: { sha: 'b'.repeat(40), repo: { full_name: 'mallory/web' } } } }), 'd3');
  const fork = await bySha('b');
  assert.equal(fork.github.fork, true); assert.equal(fork.config.aggressive, false); assert.equal(fork.config.auth, undefined, 'fork: no login');
  await hook('deployment_status', { repository: { id: 77, full_name: 'acme/web' }, deployment: { sha: 'c'.repeat(40) }, deployment_status: { state: 'success', environment_url: 'https://pr-11.preview.test/' } }, 'd4');
  const prev = await bySha('c');
  assert.equal(prev.target_url, 'https://pr-11.preview.test/'); assert.equal(prev.config.aggressive, false); assert.equal(prev.config.auth, undefined);
  assert.equal((await hook('pull_request', { ...pr(), repository: { id: 999, full_name: 'other/repo' } }, 'd5')).json().status, 'ignored: repo not linked');
});

test('report: status + ONE comment per PR (updated, not duplicated); page paths can\'t inject mentions/links/markdown', needsPg, async () => {
  const { t, u, org, pid, hook } = await setup(); proof = { project: pid };
  await t.as(u).post(`/orgs/${org}/projects/${pid}/github`, { repo: 'acme/web', installationId: 42 });
  await hook('pull_request', pr(), 'r1');
  const run = (await t.db.query(`select id from runs where github->>'sha' = $1`, ['a'.repeat(40)])).rows[0].id;
  await t.db.query(`update runs set status = 'failed', verdict = 'regressions', finished_at = now(), secrets_enc = null where id = $1`, [run]);
  await t.db.query(`insert into run_diffs (run_id, org_id, key, kind, status) values ($1,$2,$3,'screenshot','changed')`, [run, org, 'desktop /@octocat`) [click](https://evil.test) <img src=x>\n# owned']);
  calls.length = 0;
  await t.github!.report(run, org); await t.github!.report(run, org);
  const comments = calls.filter(c => /\/comments/.test(c.path));
  assert.deepEqual(comments.map(c => c.method), ['POST', 'PATCH'], 'created once, then updated');
  const body: string = comments[0].body.body;
  assert.ok(!body.includes('@octocat') && body.includes('@​octocat'), 'no mention');
  assert.ok(/^\*\*`chromium › desktop`\*\* \(1\)$/m.test(body), 'grouped under engine › device: ' + body);
  assert.ok(/`\/@​octocat\) \[click\]\(https:\/\/evil\.test\) <img src=x># owned`/.test(body), 'path stays inside one code span: ' + body);
  assert.ok(!/^# owned/m.test(body), 'no injected heading');
  assert.equal(calls.find(c => /statuses/.test(c.path))!.body.state, 'failure');
  // a hostile group name (first word of the key) can't break out either
  await t.db.query(`insert into run_diffs (run_id, org_id, key, kind, status) values ($1,$2,$3,'screenshot','changed')`, [run, org, '**x`@a](https://e.test) /p']);
  calls.length = 0; await t.github!.report(run, org);
  const b2: string = calls.find(c => /\/comments/.test(c.path))!.body.body;
  assert.ok(b2.includes('**`chromium › **x@​a](https://e.test)`** (1)'), b2);
  await t.db.query(`insert into run_diffs (run_id, org_id, key, kind, status) values ($1,$2,'webkit:pixel-8-portrait /a','screenshot','changed')`, [run, org]);
  calls.length = 0; await t.github!.report(run, org);
  const b3: string = calls.find(c => /\/comments/.test(c.path))!.body.body;
  assert.ok(b3.indexOf('**`chromium › ') < b3.indexOf('**`webkit › pixel-8-portrait`** (1)') && b3.includes('- changed: `/a`'), b3);
});
