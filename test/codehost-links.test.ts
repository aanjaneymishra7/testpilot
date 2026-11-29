/** Phase 6 step 4: linked repos list / unlink API (org-scoped, owner-only unlink, no secrets) + dashboard linking flow in Chrome. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const TOKEN = 'glpat-0123456789abcdef'; let PID = '';
const fakeGitLab = () => http.createServer((q, s) => {
  s.setHeader('content-type', 'application/json');
  if (q.headers['private-token'] !== TOKEN) { s.statusCode = 401; return s.end('{}'); }
  if (q.url === '/api/v4/projects/acme%2Fweb') return s.end(JSON.stringify({ id: 55, path_with_namespace: 'acme/web', default_branch: 'main' }));
  if (q.url!.startsWith('/api/v4/projects/55/repository/files/')) return s.end(JSON.stringify({ project: PID }));
  s.end('{}');
});

test('links: dashboard links GitLab (secret shown once), list shows it without secrets, members cannot unlink, other orgs cannot see it', { ...needsPg, ...nonRoot }, async () => {
  const srv = fakeGitLab(); await new Promise<void>(r => srv.listen(6086, '127.0.0.1', r));
  const port = 4976, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('own@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    PID = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'Shop', config: { url: 'http://127.0.0.1:9/', maxPages: 1 } })).json().id;
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage(); page.on('dialog', d => d.accept());
    await page.goto(`${base}/app/orgs/${org}/projects/${PID}`);
    await page.getByText('No repositories linked yet.').waitFor({ timeout: 15000 });
    await page.fill('form.link-gitlab input[name=baseUrl]', 'http://127.0.0.1:6086');
    await page.fill('form.link-gitlab input[name=project]', 'acme/web');
    await page.fill('form.link-gitlab input[name=token]', 'glpat-wrong-token-xx');
    await page.click('form.link-gitlab button[type=submit]');
    await page.getByText(/GitLab answered 401/).first().waitFor({ timeout: 10000 });
    await page.fill('form.link-gitlab input[name=token]', TOKEN);
    await page.click('form.link-gitlab button[type=submit]');
    const secret = (await page.locator('code.secret').textContent({ timeout: 10000 }))!;
    assert.ok(secret.length >= 30);
    assert.equal(await page.inputValue('form.link-gitlab input[name=token]'), '', 'token field cleared');
    await page.click('button:has-text("Done")');
    await page.locator('td', { hasText: 'acme/web (http://127.0.0.1:6086)' }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('code.secret').count(), 0, 'secret not shown again');

    const list = await t.as(u).get(`/orgs/${org}/projects/${PID}/links`);
    assert.equal(list.json().links.length, 1); assert.ok(!list.body.includes(secret) && !list.body.includes(TOKEN) && !/token|secret/i.test(Object.keys(list.json().links[0]).join()));
    // another org can't list or unlink it
    const x = await t.user('x@x.io'); const org2 = (await t.as(x).post('/orgs', { name: 'X' })).json().id;
    assert.equal((await t.as(x).get(`/orgs/${org}/projects/${PID}/links`)).statusCode, 404);
    assert.equal((await t.as(x).del(`/orgs/${org2}/projects/${PID}/links/gitlab/${list.json().links[0].id}`)).statusCode, 404);
    // a member sees it but can't unlink
    await t.db.query(`insert into memberships (org_id, user_id, role) select $1, id, 'member' from users where email = 'x@x.io'`, [org]);
    assert.equal((await t.as(x).get(`/orgs/${org}/projects/${PID}/links`)).statusCode, 200);
    assert.equal((await t.as(x).del(`/orgs/${org}/projects/${PID}/links/gitlab/${list.json().links[0].id}`)).statusCode, 403);
    // owner unlinks in the dashboard
    await page.click('button:has-text("Unlink")');
    await page.click('#modal-ok');   // the designed confirm dialog (replaced the browser's confirm())
    await page.getByText('No repositories linked yet.').waitFor({ timeout: 10000 });
    assert.equal((await t.db.query(`select count(*)::int n from host_links`)).rows[0].n, 0);
  } finally { await browser.close(); await t.app.close(); srv.close(); }
});
