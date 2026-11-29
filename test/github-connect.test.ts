/** One-click GitHub connect: install -> GitHub redirects back -> pick repo. Against a local stand-in GitHub (web + API). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, createHmac } from 'node:crypto';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SECRET = 'webhook-secret-0123456789abcdef';
const BASE = 'http://127.0.0.1:6082';
const repo = (id: number, full_name: string, push: boolean, admin = false) => ({ id, full_name, permissions: { pull: true, push, admin } });
// What installation 42 contains, as seen by alice's own GitHub token. bob's token can't see installation 42 at all.
let aliceRepos: any[] = [];
const seen: string[] = [];
let gh: http.Server;
before(async () => {
  gh = http.createServer((q, s) => { let b = ''; q.on('data', c => b += c); q.on('end', () => {
    seen.push(`${q.method} ${q.url} ${b}`);
    const send = (code: number, o: unknown) => { s.writeHead(code, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (q.url === '/login/oauth/access_token') {
      const p = JSON.parse(b || '{}');
      if (p.client_id !== 'Iv1.client' || p.client_secret !== 'client-secret') return send(200, { error: 'incorrect_client_credentials' });
      return send(200, p.code === 'alice-code' ? { access_token: 'ghu_alice' } : p.code === 'bob-code' ? { access_token: 'ghu_bob' } : { error: 'bad_verification_code' });
    }
    if (q.url!.startsWith('/user/installations/42/repositories')) {
      if (q.headers.authorization !== 'Bearer ghu_alice') return send(404, {});
      const page = Number(new URL(q.url!, BASE).searchParams.get('page'));
      return send(200, { total_count: aliceRepos.length, repositories: aliceRepos.slice((page - 1) * 100, page * 100) });
    }
    if (q.url!.startsWith('/user/installations/')) return send(404, {});   // like GitHub: installations you can't see don't exist
    if (q.url!.startsWith('/app/installations/')) return send(201, { token: 'ghs_test' });
    send(200, {});
  }); });
  await new Promise<void>(r => gh.listen(6082, '127.0.0.1', r));
});
after(() => gh.close());

async function setup(connect = true) {
  const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const t = await platform({ guard, github: { appId: '123', privateKey, webhookSecret: SECRET, api: BASE, ...(connect ? { slug: 'testpilot-app', clientId: 'Iv1.client', clientSecret: 'client-secret', web: BASE } : {}) } } as any);
  const u = await t.user('own@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
  const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'Web',$2) returning id`, [org, { url: 'https://shop.test/', maxPages: 2 }])).rows[0].id;
  const start = async (who = u) => { const r = await t.as(who).post(`/orgs/${org}/projects/${pid}/github/connect`); assert.equal(r.statusCode, 200, r.body);
    const url = new URL(r.json().installUrl); assert.equal(url.origin + url.pathname, `${BASE}/apps/testpilot-app/installations/new`); return url.searchParams.get('state')!; };
  const back = (who: any, q: Record<string, string>) => (who ? t.as(who) : t).get('/github/setup?' + new URLSearchParams(q));
  return { t, u, org, pid, start, back };
}
const links = async (t: any) => (await t.db.query(`select repo_id::int, repo_full_name, installation_id::int, project_id from repo_links order by repo_id`)).rows;

test('start: owners only, own project only, and a clear message when the server is not set up for it', needsPg, async () => {
  const { t, u, org, pid } = await setup();
  const m = await t.user('mem@x.io'); await t.db.query(`insert into memberships (org_id, user_id, role) values ($1,$2,'member')`, [org, m.id]);
  assert.equal((await t.as(m).post(`/orgs/${org}/projects/${pid}/github/connect`)).statusCode, 403);
  const e = await t.user('evil@x.io'); const E = (await t.as(e).post('/orgs', { name: 'E' })).json().id;
  assert.equal((await t.as(e).post(`/orgs/${E}/projects/${pid}/github/connect`)).statusCode, 404, 'another org\'s project');
  assert.equal((await t.as(u).post(`/orgs/${org}/projects/not-a-uuid/github/connect`)).statusCode, 404);
  const r = await t.as(u).post(`/orgs/${org}/projects/${pid}/github/connect`); const state = new URL(r.json().installUrl).searchParams.get('state')!;
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  const row = (await t.db.query(`select state_hash from github_connects`)).rows[0];
  assert.notEqual(row.state_hash, state, 'only a hash of the state is stored');
  for (let i = 0; i < 9; i++) await t.as(u).post(`/orgs/${org}/projects/${pid}/github/connect`);
  assert.equal((await t.as(u).post(`/orgs/${org}/projects/${pid}/github/connect`)).statusCode, 429, 'at most 10 pending per person');
  const off = await setup(false);
  const r2 = await off.t.as(off.u).post(`/orgs/${off.org}/projects/${off.pid}/github/connect`);
  assert.equal(r2.statusCode, 501); assert.match(r2.json().message, /GITHUB_APP_SLUG/);
});

test('return with one pushable repo links it in one click; pull-only repos are never offered; the user token is not stored', needsPg, async () => {
  const { t, u, pid, start, back } = await setup();
  aliceRepos = [repo(77, 'acme/web', true), repo(78, 'acme/docs', false)];
  const state = await start();
  const notIn = await back(null, { state, code: 'alice-code', installation_id: '42', setup_action: 'install' });
  assert.equal(notIn.statusCode, 302); assert.match(String(notIn.headers.location), /^\/login\?next=%2Fgithub%2Fsetup%3F/, 'logged out: log in, then come back');
  const r = await back(u, { state, code: 'alice-code', installation_id: '42', setup_action: 'install' });
  assert.equal(r.statusCode, 302, r.body); assert.match(String(r.headers.location), new RegExp(`/projects/${pid}\\?github=linked$`));
  assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.deepEqual(await links(t), [{ repo_id: 77, repo_full_name: 'acme/web', installation_id: 42, project_id: pid }]);
  assert.ok(!JSON.stringify((await t.db.query(`select * from github_connects`)).rows).includes('ghu_'), 'user token never stored');
  const again = await back(u, { state, code: 'alice-code', installation_id: '42' });
  assert.equal(again.statusCode, 400, 'state is single-use'); assert.match(again.body, /expired or was already used/);
});

test('the installation id in the URL proves nothing: another person\'s state, someone else\'s installation, a forged code, or an expired state all fail', needsPg, async () => {
  const { t, u, org, start, back } = await setup();
  aliceRepos = [repo(77, 'acme/web', true)];
  // bob is an owner of his own org, steals alice's state link: refused (state is bound to alice)
  const bob = await t.user('bob@x.io'); await t.as(bob).post('/orgs', { name: 'B' });
  const s1 = await start();
  assert.equal((await back(bob, { state: s1, code: 'bob-code', installation_id: '42' })).statusCode, 400);
  // alice's own state, but bob's GitHub code (bob can't see installation 42): refused, nothing linked
  const s2 = await start();
  const r2 = await back(u, { state: s2, code: 'bob-code', installation_id: '42' }); assert.equal(r2.statusCode, 403, r2.body); assert.match(r2.body, /cannot see that installation/);
  // alice's code but an installation id she typed in that isn't hers
  const s3 = await start(); assert.equal((await back(u, { state: s3, code: 'alice-code', installation_id: '43' })).statusCode, 403);
  // forged code / no code / junk
  const s4 = await start(); assert.equal((await back(u, { state: s4, code: 'made-up', installation_id: '42' })).statusCode, 502);
  const s5 = await start(); const nc = await back(u, { state: s5, installation_id: '42' }); assert.equal(nc.statusCode, 400); assert.match(nc.body, /Request user authorization/);
  for (const q of [{ state: 'x', code: 'alice-code', installation_id: '42' }, { state: s5, code: 'alice-code', installation_id: '-1' }, { state: s5, code: 'a b', installation_id: '42' }])
    assert.equal((await back(u, q)).statusCode, 400, JSON.stringify(q));
  // expired
  const s6 = await start(); await t.db.query(`update github_connects set expires_at = now() - interval '1 second'`);
  assert.equal((await back(u, { state: s6, code: 'alice-code', installation_id: '42' })).statusCode, 400);
  // demoted to member after starting
  await t.db.query(`update github_connects set expires_at = now() + interval '10 minutes' where installation_id is null`);
  const s7 = await start(); await t.db.query(`update memberships set role = 'member' where user_id = $1 and org_id = $2`, [u.id, org]);
  const r7 = await back(u, { state: s7, code: 'alice-code', installation_id: '42' }); assert.equal(r7.statusCode, 403, r7.body);
  assert.deepEqual(await links(t), [], 'nothing was linked');
});

test('several pushable repos: pick one; only listed repos, only by the same owner, only once; then PR webhooks work with no repo file', needsPg, async () => {
  const { t, u, org, pid, start, back } = await setup();
  aliceRepos = [repo(77, 'acme/web', true), repo(79, 'acme/api', false, true), repo(78, 'acme/docs', false), repo(80, '../evil', true)];
  const st = await start();
  const r = await back(u, { state: st, code: 'alice-code', installation_id: '42' });
  assert.equal((await back(u, { state: st, code: 'alice-code', installation_id: '42' })).statusCode, 400, 'state is single-use even before a repo is picked');
  const id = new URL(String(r.headers.location), 'https://app.test').searchParams.get('github')!;
  assert.match(id, /^[0-9a-f-]{36}$/, String(r.headers.location));
  const base = `/orgs/${org}/projects/${pid}/github/connect/${id}`;
  assert.deepEqual((await t.as(u).get(base)).json().repos, [{ id: 77, fullName: 'acme/web' }, { id: 79, fullName: 'acme/api' }], 'push or admin only; bad names dropped');
  const other = await t.user('o2@x.io'); await t.db.query(`insert into memberships (org_id, user_id, role) values ($1,$2,'owner')`, [org, other.id]);
  assert.equal((await t.as(other).get(base)).statusCode, 404, 'another owner of the same org can\'t use my connection');
  assert.equal((await t.as(other).post(base, { repoId: 77 })).statusCode, 404);
  assert.equal((await t.as(u).post(base, { repoId: 78 })).statusCode, 400, 'pull-only repo was never offered');
  assert.equal((await t.as(u).post(base, { repoId: 'x' })).statusCode, 400);
  const ok = await t.as(u).post(base, { repoId: 79 }); assert.equal(ok.statusCode, 200, ok.body); assert.equal(ok.json().repo, 'acme/api');
  assert.equal((await t.as(u).post(base, { repoId: 77 })).statusCode, 404, 'single use');
  assert.deepEqual((await links(t)).map((l: any) => l.repo_full_name), ['acme/api']);
  // the linked repo now gets PR runs (no .github/testpilot.json needed)
  const raw = JSON.stringify({ action: 'opened', repository: { id: 79, full_name: 'acme/api' }, pull_request: { number: 3, head: { sha: 'd'.repeat(40), repo: { full_name: 'acme/api' } } } });
  const hook = await t.app.inject({ method: 'POST', url: '/github/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'c1', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex') } });
  assert.match(String(hook.json().status), /^run /, hook.body);
});

test('a big installation is read page by page (up to 500 repos)', needsPg, async () => {
  const { t, u, org, pid, start, back } = await setup();
  aliceRepos = Array.from({ length: 230 }, (_, i) => repo(1000 + i, `acme/r${i}`, true));
  seen.length = 0;
  const r = await back(u, { state: await start(), code: 'alice-code', installation_id: '42' });
  const id = new URL(String(r.headers.location), 'https://app.test').searchParams.get('github')!;
  assert.equal((await t.as(u).get(`/orgs/${org}/projects/${pid}/github/connect/${id}`)).json().repos.length, 230);
  assert.equal(seen.filter(s => s.includes('/user/installations/42/repositories')).length, 3);
});

test('E2E in Chrome: Connect GitHub -> GitHub install page -> back -> pick a repo -> linked', { ...needsPg, skip: process.getuid?.() === 0 && 'browser needs non-root' }, async () => {
  const { chromium } = await import('playwright-core');
  const port = 4981, appBase = `http://127.0.0.1:${port}`;
  // GitHub's install page: after "Install", it sends the browser to the app's Setup URL with installation_id, code and the state.
  const web = http.createServer((q, s) => {
    const u = new URL(q.url!, 'http://x');
    if (u.pathname === '/apps/testpilot-app/installations/new') { s.writeHead(302, { location: `${appBase}/github/setup?installation_id=42&setup_action=install&code=alice-code&state=${u.searchParams.get('state')}` }); return s.end(); }
    gh.emit('request', q, s);   // everything else: the API stand-in above
  });
  await new Promise<void>(r => web.listen(6083, '127.0.0.1', r));
  aliceRepos = [repo(77, 'acme/web', true), repo(79, 'acme/api', true), repo(78, 'acme/docs', false)];
  const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const t = await platform({ appUrl: appBase, guard, github: { appId: '123', privateKey, webhookSecret: SECRET, api: BASE, slug: 'testpilot-app', clientId: 'Iv1.client', clientSecret: 'client-secret', web: 'http://127.0.0.1:6083' } } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('own@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
    const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'Web',$2) returning id`, [org, { url: 'https://shop.test/', maxPages: 2 }])).rows[0].id;
    const ctx = await browser.newContext(); const [name, value] = u.cookie.split('=');
    await ctx.addCookies([{ name, value, url: appBase }]);
    const page = await ctx.newPage();
    await page.goto(`${appBase}/app/orgs/${org}/projects/${pid}`);
    await page.getByRole('button', { name: 'Connect GitHub' }).click();
    await page.getByText('Pick the GitHub repository for this project').waitFor();
    assert.deepEqual(await page.locator('select[name=repo] option').allTextContents(), ['acme/web', 'acme/api'], 'pull-only repo not offered');
    assert.match(page.url(), /\?github=[0-9a-f-]{36}$/);
    await page.selectOption('select[name=repo]', { label: 'acme/api' });
    await page.locator('form', { hasText: 'Pick the GitHub repository' }).getByRole('button', { name: 'Link', exact: true }).click();
    await page.locator('td', { hasText: 'acme/api' }).waitFor();
    assert.doesNotMatch(page.url(), /github=/, 'query cleared after linking');
    assert.deepEqual((await links(t)).map((l: any) => l.repo_full_name), ['acme/api']);
    // Logged out by the time GitHub sends them back: log in, then the connect finishes (one pushable repo left -> linked).
    aliceRepos = [repo(81, 'acme/shop', true)];
    const installUrl = (await t.as(u).post(`/orgs/${org}/projects/${pid}/github/connect`)).json().installUrl;
    const fresh = await (await browser.newContext()).newPage();
    await fresh.goto(installUrl); await fresh.waitForURL(/\/login\?next=/);
    await fresh.fill('input[name=email]', 'own@x.io'); await fresh.fill('input[name=password]', 'correct-Horse-battery-9'); await fresh.click('button[type=submit]');
    await fresh.getByText('GitHub connected.').waitFor();
    assert.ok((await links(t)).some((l: any) => l.repo_full_name === 'acme/shop'));
  } finally { await browser.close(); await t.app.close(); web.close(); }
});
