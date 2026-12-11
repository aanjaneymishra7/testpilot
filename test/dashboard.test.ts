/** Phase 2A step 8: dashboard. Headers/static via HTTP; full user flow + XSS attempts in a REAL Chrome. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { Worker, type Executor } from '../src/runs/worker.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const PUBLIC = '127.0.0.2';
const guard = { lookupFn: async () => [PUBLIC], treatAsPublic: [PUBLIC] };

test('pages carry a strict CSP and anti-framing headers; static files are an allow-list (no traversal)', needsPg, async () => {
  const t = await platform();
  for (const p of ['/login', '/app', '/app/orgs/00000000-0000-0000-0000-000000000000/runs/00000000-0000-0000-0000-000000000000']) {
    const r = await t.get(p);
    assert.equal(r.statusCode, 200, p);
    const csp = String(r.headers['content-security-policy']);
    for (const d of ["script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "default-src 'none'"]) assert.ok(csp.includes(d), d);
    assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.doesNotMatch(r.body, /<script>|<script(?![^>]*\bsrc=)|\son[a-z]+=/i, 'no inline script or handlers in the shell');
  }
  assert.match(String((await t.get('/static/app.js')).headers['content-type']), /javascript/);
  for (const p of ['/static/../package.json', '/static/..%2fpackage.json', '/static/app.ts', '/static/routes.ts', '/static/constructor', '/static/__proto__'])
    assert.equal((await t.get(p)).statusCode, 404, p);
});

test('the dashboard and admin scripts never turn text into HTML (no innerHTML / document.write / eval anywhere)', () => {
  for (const f of ['app.js', 'admin.js']) {
    const code = readFileSync('src/dashboard/static/' + f, 'utf8').replace(/\/\/.*$/gm, '');
    for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'setAttribute(\'on', 'srcdoc'])
      assert.ok(!code.includes(sink), f + ': ' + sink);
  }
});

test('E2E in Chrome: sign up, confirm, log in, create org, start a run; hostile findings render as harmless text; key shown once', { ...needsPg, ...nonRoot }, async () => {
  const port = 4971;
  const t = await platform({ appUrl: `http://127.0.0.1:${port}`, guard, domainDeps: { guard } } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  const dialogs: string[] = []; const cspViolations: string[] = [];
  try {
    const page = await browser.newPage();
    page.on('dialog', d => { dialogs.push(d.message()); void d.dismiss(); });
    page.on('console', m => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text()); });
    const base = `http://127.0.0.1:${port}`;
    // sign up -> confirm -> log in
    await page.goto(base + '/signup');
    // SCOPE-18: name + organisation + password twice; a mismatch is caught in the browser and nothing is sent
    await page.fill('input[name=name]', 'Zoe Park'); await page.fill('input[name=email]', 'zoe@x.io'); await page.fill('input[name=orgName]', 'Zoe Studio');
    await page.fill('input[name=password]', 'correct-Horse-battery-9'); await page.fill('input[name=passwordConfirm]', 'correct-Horse-battery-8');
    let signupCalls = 0; page.on('request', r => { if (r.url().endsWith('/auth/signup')) signupCalls++; });
    await page.click('button[type=submit]'); await page.getByText('Passwords don\'t match.').waitFor();
    assert.equal(signupCalls, 0, 'nothing sent when the passwords differ');
    assert.equal(await page.getAttribute('input[name=passwordConfirm]', 'aria-invalid'), 'true');
    await page.fill('input[name=passwordConfirm]', 'correct-Horse-battery-9'); await page.click('button[type=submit]');
    await page.getByText('Check your email').waitFor();
    await t.flush(); const vt = t.mail.link('zoe@x.io', '/verify-email');
    await page.goto(base + '/verify-email?token=' + vt); await page.getByText('Email confirmed').waitFor();
    await page.goto(base + '/app'); await page.waitForURL(/\/login/);
    await page.fill('input[name=email]', 'zoe@x.io'); await page.fill('input[name=password]', 'correct-Horse-battery-9'); await page.click('button[type=submit]');
    await page.waitForURL(base + '/app');
    // the organisation named at sign-up exists once the email is confirmed, and the menu shows the name
    await page.locator('.org-list', { hasText: 'Zoe Studio' }).waitFor();
    await page.click('#account-btn'); await page.locator('#account-menu .who', { hasText: 'Zoe Park' }).waitFor();
    assert.equal((await page.textContent('#account-btn .avatar'))?.trim(), 'ZP'); await page.keyboard.press('Escape');
    // create an org whose NAME is an XSS attempt
    const evilName = '<img src=x onerror="window.__pwned=1">Acme';
    await page.fill('input[name=name]', evilName); await page.click('button[type=submit]');
    await page.waitForURL(/\/app\/orgs\/[0-9a-f-]{36}$/);
    await page.locator('h1', { hasText: 'Acme' }).waitFor();
    assert.equal(await page.locator('h1').textContent(), evilName, 'shown as text');
    const orgId = page.url().split('/').pop()!;
    // start a run from the form
    await page.fill('input[name=url]', 'https://shop.example.io/'); await page.click('button[type=submit]');
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/); await page.locator('.status', { hasText: 'queued' }).waitFor();
    const runId = page.url().split('/').pop()!;
    // the "site" produces hostile findings; a worker finishes the run
    const evil: Executor = async (cfg, run) => ({ ...run, status: 'failed', pagesVisited: [cfg.url], requests: [], steps: [], artifacts: [], findings: [
      { type: 'http-error', severity: 'critical', url: 'javascript:window.__pwned=2', message: '<script>window.__pwned=3</script><img src=x onerror="window.__pwned=4">' },
      { type: 'x', severity: '"><svg onload=window.__pwned=5>' as any, url: '//evil.example/x', message: '</td></tr></table><iframe src="https://evil.example">' }] });
    await new Worker(t.db, t.secretBox, { executor: evil, outRoot: t.outRoot }).runOnce();
    await page.locator('.status', { hasText: 'failed' }).waitFor({ timeout: 10_000 });                 // the page polls until the run ends
    const html = await page.locator('#app').innerHTML();
    assert.ok(html.includes('&lt;script&gt;window.__pwned=3'), 'escaped');
    // our own Lucide icons are created with DOM calls and tagged data-icon (page text can never add attributes)
    assert.equal(await page.locator('#app img, #app script, #app iframe, #app svg:not([data-icon])').count(), 0, 'no injected elements');
    assert.equal(await page.locator('#app a[href^="javascript:"], #app a[href^="//"]').count(), 0, 'no hostile links');
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined, 'no injected script ran');
    for (const path of [`/app/orgs/${orgId}/runs/${runId}`, `/app/orgs/${orgId}`, `/app/orgs/${orgId}/members`, `/app/orgs/${orgId}/keys`, `/app/orgs/${orgId}/domains`, '/app']) {
      await page.goto(base + path); await page.waitForLoadState('networkidle');
      const text = (await page.locator('#app').textContent()) ?? '';
      assert.ok(!/\[object |\bnull\b|\bundefined\b|Loading…/.test(text), `${path}: ${text.slice(0, 200)}`);
    }
    // API key: shown once
    await page.goto(`${base}/app/orgs/${orgId}/keys`);
    await page.fill('input[name=name]', 'CI'); await page.click('button[type=submit]');
    const key = (await page.locator('pre.secret').textContent())!;
    assert.match(key, /^tp_live_/);
    await page.reload(); await page.getByText('last used').waitFor();
    assert.ok(!(await page.content()).includes(key.slice(14)), 'not shown again');
    // members page and log out
    await page.goto(`${base}/app/orgs/${orgId}/members`); await page.locator('main').getByText('zoe@x.io').first().waitFor();
    // account menu (SCOPE-17): opens from the keyboard, Esc closes it and returns focus, then Log out
    await page.focus('#account-btn'); await page.keyboard.press('ArrowDown');
    assert.equal(await page.getAttribute('#account-btn', 'aria-expanded'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'menuitem', 'focus moves into the menu');
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#account-menu'), false);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'account-btn', 'focus goes back to the button');
    await page.click('#account-btn'); await page.getByRole('menuitem', { name: 'Log out' }).click(); await page.waitForURL(/\/login/);
    assert.equal((await page.request.get(base + '/auth/me')).status(), 401);
    assert.deepEqual(dialogs, [], 'no unexpected dialogs'); assert.deepEqual(cspViolations, [], 'our own page never violates its CSP');
    assert.ok(runId);
  } finally { await browser.close(); await t.app.close(); }
});

test('E2E in Chrome: upload an API spec, start an API run, see findings with evidence; a hostile spec title stays text', { ...needsPg, ...nonRoot }, async () => {
  const { startStandinApi, standinSpec } = await import('./fixtures/standin-api.js');
  const { inProcessExecutor } = await import('../src/runs/executors.js');
  const api = await startStandinApi(6021, '127.0.0.2', { vulnerable: true });
  const port = 4972, base = `http://127.0.0.1:${port}`, target = 'http://shop-api.test:6021';
  const t = await platform({ appUrl: base, guard, domainDeps: { guard } } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('amy@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/app/orgs/${org}/api`);
    const spec = { ...standinSpec(target), info: { title: '<img src=x onerror="window.__pwned=1">Shop' } };
    await page.setInputFiles('input[type=file]', { name: 'shop.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(spec)) });
    await page.click('button:has-text("Upload")');
    await page.getByText('9 endpoints').first().waitFor();
    await page.fill('input[name=url]', target); await page.fill('input[name=a]', 'tok-alice-0123456789abcdef');
    await page.click('button:has-text("Start API run")');
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, apiGuard: guard, verifiedHosts: async () => [] }).runOnce();
    await page.locator('.status', { hasText: 'failed' }).waitFor({ timeout: 10_000 });
    await page.locator('summary', { hasText: 'Evidence' }).first().waitFor();
    assert.match((await page.locator('#app').textContent())!, /passwordHash/);
    await page.goto(`${base}/app/orgs/${org}/api`); await page.getByText('9 endpoints').first().waitFor();
    assert.equal(await page.locator('#app img').count(), 0); assert.equal(await page.evaluate(() => (window as any).__pwned), undefined);
    assert.ok(!(await page.content()).includes('tok-alice-0123456789abcdef'), 'token never shown back');
  } finally { await browser.close(); await t.app.close(); await api.close(); }
});

test('E2E in Chrome: create a project, run it twice, review a visual change (3 images) and accept it', { ...needsPg, ...nonRoot }, async () => {
  const { inProcessExecutor } = await import('../src/runs/executors.js');
  let changed = false;
  const site = (await import('node:http')).createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<h1>Shop</h1>${changed ? '<div style="width:40px;height:40px;background:red"></div>' : ''}<a href="/x%3Cimg%20src=x%20onerror=window.__pwned=1%3E">x</a>`); });
  await new Promise<void>(r => site.listen(6091, '127.0.0.1', r));
  const port = 4973, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('vis@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/app/orgs/${org}/projects`);
    await page.fill('input[name=name]', 'Shop'); await page.fill('input[name=url]', 'http://127.0.0.1:6091/'); await page.click('button:has-text("Create project")');
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
    await page.click('button:has-text("Run now")'); await page.waitForURL(/\/runs\//); await w.runOnce();
    await page.getByText('First run: this is now the baseline.').waitFor({ timeout: 15000 });
    changed = true; await page.goBack(); await page.click('button:has-text("Run now")'); await page.waitForURL(/\/runs\//); await w.runOnce();
    await page.getByText('verdict: regressions').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#visual img.shot').count() >= 3, true, 'baseline, current and diff images');
    for (const src of await page.locator('#visual img').evaluateAll(els => els.map(e => e.getAttribute('src')))) assert.match(String(src), /^\/orgs\//);
    while (await page.locator('#visual button:has-text("Accept")').count()) { await page.locator('#visual button:has-text("Accept")').first().click(); await page.waitForTimeout(400); }
    await page.getByText('verdict: pass').waitFor({ timeout: 10000 });
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined);
  } finally { await browser.close(); await t.app.close(); site.close(); }
});

test('E2E in Chrome: pick devices (plan limit shown), mobile-only change appears only under its device tab; baseline grouped by page', { ...needsPg, ...nonRoot }, async () => {
  const { inProcessExecutor } = await import('../src/runs/executors.js');
  let changed = false;
  const site = (await import('node:http')).createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<!doctype html><meta name="viewport" content="width=device-width"><style>${changed ? '@media (max-width:500px){h1{background:red}}' : ''}</style><h1>Shop</h1>`); });
  await new Promise<void>(r => site.listen(6092, '127.0.0.1', r));
  const port = 4974, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('dev@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'Shop', config: { url: 'http://127.0.0.1:6092/', maxPages: 1 } })).json().id;
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/app/orgs/${org}/projects/${pid}`);
    for (const n of ['pixel-8:portrait', 'iphone-se:portrait', 'iphone-se:landscape']) await page.check(`input[name="${n}"]`);
    await page.click('button:has-text("Save devices")');
    await page.getByText(/free plan allows 2/).first().waitFor({ timeout: 10000 });
    await page.uncheck('input[name="iphone-se:landscape"]'); await page.click('button:has-text("Save devices")');
    await page.getByText('iphone-se (portrait) · pixel-8 (portrait)').waitFor({ timeout: 10000 });
    const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
    await page.click('button:has-text("Run now")'); await page.waitForURL(/\/runs\//); await w.runOnce();
    await page.getByText('First run: this is now the baseline.').waitFor({ timeout: 30000 });
    changed = true; await page.goBack(); await page.click('button:has-text("Run now")'); await page.waitForURL(/\/runs\//); await w.runOnce();
    await page.getByText('verdict: regressions').waitFor({ timeout: 30000 });
    const heads = await page.locator('#visual h3').allTextContents();
    assert.ok(heads.some(x => x.startsWith('iphone-se-portrait /')) && heads.some(x => x.startsWith('pixel-8-portrait /')), JSON.stringify(heads));
    assert.ok(!heads.some(x => x.startsWith('desktop ')), 'desktop unchanged: ' + JSON.stringify(heads));
    await page.click('#visual .tabs button:has-text("pixel-8-portrait")');
    await page.waitForFunction(() => [...document.querySelectorAll('#visual h3')].every(e => e.textContent!.startsWith('pixel-8-portrait ')));
    await page.goto(`${base}/app/orgs/${org}/projects/${pid}`);
    await page.locator('figcaption', { hasText: 'pixel-8-portrait' }).first().waitFor({ timeout: 10000 });
    assert.ok((await page.locator('section h3.url').allTextContents()).includes('/'));
  } finally { await browser.close(); await t.app.close(); site.close(); }
});

test('E2E in Chrome: engine tabs filter review by engine, then device; engine picker shows only enabled engines', { ...needsPg, ...nonRoot }, async () => {
  const port = 4975, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('eng@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Acme' })).json().id;
    const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'Shop', config: { url: 'http://127.0.0.1:9/', maxPages: 1 } })).json().id;
    const run = (await t.db.query(`insert into runs (org_id, target_url, config, project_id, status, verdict, finished_at, summary) values ($1,'http://127.0.0.1:9/','{}',$2,'failed','regressions',now(),'{}') returning id`, [org, pid])).rows[0].id;
    for (const k of ['desktop /', 'pixel-8-portrait /', 'webkit:desktop /', 'webkit:pixel-8-portrait /', 'webkit:pixel-8-portrait /cart'])
      await t.db.query(`insert into run_diffs (run_id, org_id, key, kind, status) values ($1,$2,$3,'screenshot','changed')`, [run, org, k]);
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/app/orgs/${org}/runs/${run}`);
    await page.locator('#visual .tabs.engines button', { hasText: 'webkit (3)' }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#visual h3').count(), 5);
    await page.click('#visual .tabs.engines button:has-text("webkit")');
    await page.waitForFunction(() => document.querySelectorAll('#visual h3').length === 3);
    assert.ok((await page.locator('#visual h3').allTextContents()).every(x => x.startsWith('webkit:')));
    await page.click('#visual .tabs.devices button:has-text("pixel-8-portrait")');
    await page.waitForFunction(() => document.querySelectorAll('#visual h3').length === 2);
    await page.click('#visual .tabs.engines button:has-text("chromium")');
    await page.waitForFunction(() => [...document.querySelectorAll('#visual h3')].every(e => !e.textContent!.includes('webkit')) && document.querySelectorAll('#visual h3').length === 2);
    await page.goto(`${base}/app/orgs/${org}/projects/${pid}`);
    await page.getByText('only Chromium is enabled on this server').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('input[name="engine:webkit"]').count(), 0, 'disabled engines are not offered');
  } finally { await browser.close(); await t.app.close(); }
});
