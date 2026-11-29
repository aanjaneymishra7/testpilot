// Demo: fills TestPilot with real runs (MegaShop web + NeedleBank API) and screenshots the dashboard.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { platform } from '../helpers/platform.ts';
import { Worker } from '../../src/runs/worker.ts';
import { inProcessExecutor } from '../../src/runs/executors.ts';
const SITE = 'http://127.0.0.1:7730', BANK = 'http://127.0.0.1:7731', port = 4990, base = `http://127.0.0.1:${port}`, OUT = '/tmp/shots';
mkdirSync(OUT, { recursive: true });
const kids = [spawn('node', ['test/stress/site.mjs'], { env: { ...process.env, PORT: '7730' }, stdio: 'ignore' }), spawn('node', ['test/stress/needlebank.mjs'], { env: { ...process.env, PORT: '7731' }, stdio: 'ignore' })];
await new Promise(r => setTimeout(r, 700));
const t = await platform({ appUrl: base, allowPrivateTargets: true } as any); await t.app.listen({ port, host: '127.0.0.1' });
const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true, apiGuard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] } as any,
  verifiedHosts: async () => [{ host: '127.0.0.1', includeSubdomains: false }], approve: async () => true });
const u = await t.user('anjaney@megashop.test'); const A = t.as(u);
const org = (await A.post('/orgs', { name: 'MegaShop QA' })).json().id;
await t.db.query(`INSERT INTO domains (org_id, host, token, method, verified_at) VALUES ($1, '127.0.0.1', $2, 'dns', now())`, [org, 'x'.repeat(40)]);
await A.put(`/orgs/${org}/branding`, { name: 'MegaShop', watermark: 'MEGASHOP QA', color: '#1f4e79' });
const pid = (await A.post(`/orgs/${org}/projects`, { name: 'MegaShop website', config: { url: SITE + '/', maxPages: 15, performance: true, seo: true, contentChecks: true, securityChecks: true, formChecks: true,
  a11y: { level: 'AA' }, auth: { loginUrl: SITE + '/login', identifier: 'qa@megashop.test', password: 'Secret123!', otp: 'none', successUrlPattern: '/account' } } })).json().id;
await A.post(`/orgs/${org}/projects`, { name: 'Marketing site', config: { url: SITE + '/blog', maxPages: 2 } });
const r1 = (await A.post(`/orgs/${org}/projects/${pid}/runs`, {})).json().id; await w.runOnce();
await fetch(SITE + '/__ctl?visual=1'); const r2 = (await A.post(`/orgs/${org}/projects/${pid}/runs`, {})).json().id; await w.runOnce();
const key = (await A.post(`/orgs/${org}/keys`, { name: 'CI' })).json(); const kh = { authorization: 'Bearer ' + (key.key ?? key.token), 'content-type': 'application/json' };
const spec = (await t.app.inject({ method: 'POST', url: '/v1/api-specs', headers: kh, payload: { name: 'NeedleBank API', spec: await (await fetch(BANK + '/openapi.json')).text() } })).json();
const login = (n: string, x: string) => ({ name: n, kind: 'login', value: JSON.stringify({ url: '/auth/login', body: { username: x, password: x + '-pw' }, tokenPath: 'token' }) });
const ra = (await t.app.inject({ method: 'POST', url: '/v1/runs', headers: kh, payload: { kind: 'api', url: BANK, specId: spec.id, aggressive: true, allowDelete: true, rateLimitProbe: true, identities: [login('alice', 'alice'), login('bob', 'bob')] } })).json().id;
await w.runOnce();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 });
await ctx.addCookies([{ name: u.cookie.split('=')[0], value: u.cookie.split('=').slice(1).join('='), url: base }]);
const page = await ctx.newPage();
const shot = async (name: string, url: string, full = true) => { await page.goto(base + url, { waitUntil: 'networkidle' }).catch(() => {}); await page.waitForTimeout(500); for (let y = 0; y < 8000; y += 600) { await page.mouse.wheel(0, 600); await page.waitForTimeout(120); } await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  const vis = page.locator('section:has-text("Visual & behaviour"), div:has(> h2:has-text("Visual & behaviour"))').first(); if (name === '3-web-run' && await vis.count()) { await vis.scrollIntoViewIfNeeded(); await page.waitForTimeout(1500); await vis.screenshot({ path: `${OUT}/3b-visual.png` }); } console.log('shot', name); };
await shot('1-projects', `/app/orgs/${org}/projects`, false);
await shot('2-project', `/app/orgs/${org}/projects/${pid}`);
await shot('3-web-run', `/app/orgs/${org}/runs/${r2}`);
await shot('4-api-run', `/app/orgs/${org}/runs/${ra}`);
await shot('5-api-page', `/app/orgs/${org}/api`, false);
await shot('6-plan', `/app/orgs/${org}/plan`, false);
const rep = (await t.db.query(`SELECT name FROM run_files WHERE run_id = $1 AND name LIKE '%report.html'`, [ra])).rows[0]?.name;
if (rep) { await page.setContent(readFileSync(`${t.outRoot}/${ra}/${rep}`, 'utf8')); await page.waitForTimeout(500); await page.screenshot({ path: `${OUT}/7-api-report.png`, fullPage: false }); console.log('shot report'); }
await browser.close(); await t.app.close(); kids.forEach(k => k.kill()); process.exit(0);
