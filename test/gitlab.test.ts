/** Phase 6 step 2: GitLab adapter against a local stand-in GitLab (http on 127.0.0.1 only because tests allow private targets). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { noQuickActions } from '../src/codehost/gitlab.js';

const TOKEN = 'glpat-0123456789abcdef';
let proof: any = null; const calls: any[] = [];
const fake = () => http.createServer((q, s) => {
  let b = ''; q.on('data', d => b += d); q.on('end', () => {
    calls.push({ method: q.method, url: q.url, token: q.headers['private-token'], body: b ? JSON.parse(b) : undefined });
    s.setHeader('content-type', 'application/json');
    if (q.headers['private-token'] !== TOKEN) { s.statusCode = 401; return s.end('{}'); }
    if (q.url === '/api/v4/projects/acme%2Fweb') return s.end(JSON.stringify({ id: 55, path_with_namespace: 'acme/web', default_branch: 'main' }));
    if (q.url === '/api/v4/projects/55/repository/files/.testpilot.json/raw?ref=main') { if (!proof) { s.statusCode = 404; return s.end('{}'); } return s.end(JSON.stringify(proof)); }
    if (q.method === 'POST' && /^\/api\/v4\/projects\/55\/merge_requests\/\d+\/notes$/.test(q.url!)) return s.end(JSON.stringify({ id: 900 }));
    s.end('{}');
  });
});
const mr = (sha: string, o: Record<string, unknown> = {}, base = 'http://127.0.0.1:6083') => ({ object_kind: 'merge_request', project: { id: 55, web_url: `${base}/acme/web` },
  object_attributes: { iid: 7, action: 'open', last_commit: { id: sha.repeat(40) }, source_project_id: 55, target_project_id: 55, ...o } });

test('gitlab: link needs proof + safe URL; webhook token/replay/fork rules; status + one note; no quick actions', needsPg, async () => {
  const srv = fake(); await new Promise<void>(r => srv.listen(6083, '127.0.0.1', r));
  try {
    const t = await platform({ allowPrivateTargets: true } as any);
    const u = await t.user('g@x.io'); const org = (await t.as(u).post('/orgs', { name: 'G' })).json().id;
    const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'W', config: { url: 'http://127.0.0.1:9/', maxPages: 1 } })).json().id;
    const link = (b: object) => t.as(u).post(`/orgs/${org}/projects/${pid}/gitlab`, { baseUrl: 'http://127.0.0.1:6083', project: 'acme/web', token: TOKEN, ...b });
    // link
    let r = await link({}); assert.equal(r.statusCode, 403, r.body);
    for (const bad of [{ baseUrl: 'http://127.0.0.1:6083/x' }, { baseUrl: 'http://u:p@127.0.0.1:6083' }, { project: '../x' }, { token: 'short' }, { token: 'a b c d e f g h' }]) assert.equal((await link(bad)).statusCode, 400, JSON.stringify(bad));
    proof = { project: pid };
    r = await link({}); assert.equal(r.statusCode, 200, r.body);
    const secret = r.json().webhookSecret; assert.ok(secret.length >= 30 && !r.body.includes(TOKEN), 'secret shown once, token never returned');
    const row = (await t.db.query(`select token_enc, hook_secret_hash from host_links`)).rows[0];
    assert.ok(!row.token_enc.toString('latin1').includes(TOKEN) && !row.hook_secret_hash.toString('latin1').includes(secret), 'token encrypted, secret hashed');
    // webhook
    const hook = (p: object, uuid: string, token = secret, ev = 'Merge Request Hook') => t.app.inject({ method: 'POST', url: '/gitlab/webhook', payload: p, headers: { 'x-gitlab-token': token, 'x-gitlab-event': ev, 'x-gitlab-event-uuid': uuid } });
    assert.equal((await hook(mr('a'), 'u0', 'wrong-token-123')).statusCode, 401);
    assert.equal((await hook(mr('a', {}, 'http://127.0.0.1:6084'), 'u0b')).statusCode, 401, 'token belongs to ONE link: another instance/project is refused');
    calls.length = 0;
    assert.match((await hook(mr('a'), 'u1')).json().status, /^run /);
    assert.equal((await hook(mr('a'), 'u1')).json().status, 'duplicate ignored');
    assert.equal((await hook(mr('a'), 'u2')).json().status, 'ignored: commit already tested');
    assert.equal((await hook(mr('b', { action: 'update' }), 'u3')).json().status, 'ignored: event', 'title edit (no oldrev) is not a push');
    assert.equal((await hook(mr('c'), 'u4', secret, 'Push Hook')).json().status, 'ignored: event');
    assert.match((await hook(mr('d', { action: 'update', oldrev: 'a'.repeat(40), source_project_id: 999 }), 'u5')).json().status, /^run /);
    const runs = (await t.db.query(`select id, status, github, config from runs order by github->>'sha'`)).rows;
    assert.deepEqual(runs.map((x: any) => [x.github.host, x.github.fork, !!x.config.untrusted, x.status]), [['gitlab', false, false, 'cancelled'], ['gitlab', true, true, 'queued']], 'fork MR untrusted; the newer push superseded the older run');
    assert.ok(calls.some(c => c.method === 'POST' && c.url === `/api/v4/projects/55/statuses/${'a'.repeat(40)}` && c.body.state === 'pending'));
    // report
    const run = runs[1].id;
    await t.db.query(`update runs set status = 'failed', verdict = 'regressions', finished_at = now(), secrets_enc = null where id = $1`, [run]);
    await t.db.query(`insert into run_diffs (run_id, org_id, key, kind, status) values ($1,$2,$3,'screenshot','changed')`, [run, org, 'desktop /x@alice #1 !2 ~bug']);
    calls.length = 0; await t.gitlab.report(run, org); await t.gitlab.report(run, org);
    assert.deepEqual(calls.map(c => `${c.method} ${c.url.replace(/[0-9a-f]{40}/, 'SHA')}`), ['POST /api/v4/projects/55/statuses/SHA', 'POST /api/v4/projects/55/merge_requests/7/notes', 'POST /api/v4/projects/55/statuses/SHA', 'PUT /api/v4/projects/55/merge_requests/7/notes/900']);
    assert.equal(calls[0].body.state, 'failed');
    const body: string = calls[1].body.body;
    assert.ok(!/@alice|#1 |!2 |~bug/.test(body) && body.includes('@​alice'), body);
    assert.ok(body.split('\n').every(l => !/^\s*\//.test(l)), 'no line starts with / (quick action)');
    assert.equal(noQuickActions('ok\n/close\n  /merge\nfine'), 'ok\n​/close\n​  /merge\nfine');
  } finally { srv.close(); }
});

test('gitlab: instance URL must be https and pass the SSRF guard when private targets are not allowed', needsPg, async () => {
  const t = await platform({ guard: { lookupFn: async () => ['10.0.0.5'] } } as any);
  const u = await t.user('s@x.io'); const org = (await t.as(u).post('/orgs', { name: 'S' })).json().id;
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'W','{}') returning id`, [org])).rows[0].id;
  const link = (baseUrl: string) => t.as(u).post(`/orgs/${org}/projects/${pid}/gitlab`, { baseUrl, project: 'a/b', token: TOKEN });
  assert.equal((await link('http://gitlab.example.com')).json().message, 'baseUrl must use https');
  for (const b of ['https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]', 'https://gitlab.internal.example']) {
    const r = await link(b); assert.equal(r.statusCode, 400, b); assert.equal(r.json().error, 'url_not_allowed', b + ' ' + r.body);
  }
});

test('round 21: GitLab requests are pinned to the checked address (DNS rebinding cannot reach an internal host) and never follow redirects', async () => {
  const net = await import('node:net'); const dns = (await import('node:dns')).default; const { GitLab } = await import('../src/codehost/gitlab.js');
  let hits = 0; const internal = net.createServer(s => { hits++; s.destroy(); });
  await new Promise<void>(r => internal.listen(6087, '127.0.0.1', r));
  const orig = dns.lookup;
  (dns as any).lookup = (h: string, o: any, cb: any) => h === 'gl.rebind.test' ? (typeof o === 'function' ? o : cb)(null, o?.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4) : (orig as any)(h, o, cb);
  try {
    const gl = new GitLab({} as any, {} as any, {} as any, { appUrl: 'x', guard: { lookupFn: async () => ['93.184.216.34'] } });
    assert.equal(await gl.checkBase('https://gl.rebind.test:6087'), 'https://gl.rebind.test:6087', 'the guard sees a public address');
    await assert.rejects((gl as any).call('https://gl.rebind.test:6087', TOKEN, 'GET', '/projects/1'));
    assert.equal(hits, 0, 'the internal server the system resolver points at was never contacted');
  } finally { (dns as any).lookup = orig; internal.close(); }
  // redirects: a 302 from "GitLab" is an error, never followed (it could point anywhere)
  let followed = false;
  const redir = http.createServer((q, s) => { if (q.url!.includes('elsewhere')) { followed = true; return s.end('{}'); } s.statusCode = 302; s.setHeader('location', 'http://127.0.0.1:6088/elsewhere'); s.end(); });
  await new Promise<void>(r => redir.listen(6088, '127.0.0.1', r));
  try {
    const gl = new GitLab({} as any, {} as any, {} as any, { appUrl: 'x', allowPrivate: true });
    await assert.rejects((gl as any).call('http://127.0.0.1:6088', TOKEN, 'GET', '/projects/1'), /GitLab answered 302/);
    assert.equal(followed, false);
  } finally { redir.close(); }
});
