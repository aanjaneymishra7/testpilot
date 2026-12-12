/** Phase 10 step 3: importing Playwright, Cypress, Gherkin, CSV and Excel tests. Static parsing only. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { importFile, ImportError } from '../src/importer/import.js';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
const fx = (f: string) => readFileSync('test/fixtures/import/' + f);
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

test('Playwright: tests and steps; passwords become {{password}}; unsupported lines listed; nothing executed', () => {
  rmSync('/tmp/tp-import-pwned', { force: true });
  const r = importFile('login.spec.ts', fx('login.spec.ts'));
  assert.equal(r.format, 'playwright');
  assert.deepEqual(r.tests.map(t => t.name), ['Login works', 'Search']);
  assert.deepEqual(r.tests[0].plan, [{ action: 'goto', url: '/login' }, { action: 'type', target: 'the "Email" field', value: 'qa@x.io' }, { action: 'type', target: 'the "Password" field', value: '{{password}}' },
    { action: 'click', target: 'the "Sign in" button' }, { action: 'check', expect: 'the address contains "/dashboard"' }, { action: 'check', expect: 'the page shows "Welcome back"' }]);
  assert.deepEqual(r.tests[1].plan, [{ action: 'goto', url: '/' }, { action: 'type', target: 'the search-box element', value: 'shoes' }, { action: 'click', target: 'the "Search" element' }, { action: 'check', expect: 'the page shows "Running shoes"' }]);
  assert.ok(r.skipped.some(s => /not\.toBeVisible/.test(s.text) && /negative/.test(s.reason)));
  assert.ok(r.skipped.some(s => s.line === 11 && /evaluate/.test(s.text)), JSON.stringify(r.skipped));
  assert.ok(!existsSync('/tmp/tp-import-pwned'), 'the file was never executed');
});

test('Cypress, Gherkin (with Background), CSV and Excel', () => {
  const c = importFile('cart.cy.js', fx('cart.cy.js'));
  assert.equal(c.format, 'cypress');
  assert.deepEqual(c.tests[0].plan, [{ action: 'goto', url: '/products' }, { action: 'click', target: 'the "Add to cart" element' }, { action: 'select', target: 'the qty element', value: '2' },
    { action: 'type', target: 'the email element', value: 'a@b.c' }, { action: 'check', expect: 'the page shows "Cart: 1"' }, { action: 'check', expect: 'the address contains "/products"' }]);
  const g = importFile('checkout.feature', fx('checkout.feature'));
  assert.deepEqual(g.tests.map(t => [t.name, t.plan.length]), [['Pay page opens', 6], ['Help', 3]]);
  assert.deepEqual(g.tests[1].plan[0], { action: 'goto', url: '/shop' }, 'Background steps start every scenario');
  assert.deepEqual(g.skipped.map(s => s.line), [10]);
  const v = importFile('cases.csv', fx('cases.csv'));
  assert.deepEqual(v.tests, [{ name: 'Login', plan: [{ action: 'goto', url: '/login' }, { action: 'type', target: 'the "Email" field', value: 'a@b.c' }, { action: 'click', target: 'the "Sign in" element' }, { action: 'check', expect: 'the page shows "Welcome back"' }] }]);
  assert.deepEqual(v.skipped.map(s => [s.line, s.text]), [[5, 'Make coffee']]);
  const x = importFile('cases.xlsx', fx('cases.xlsx'));
  assert.equal(x.format, 'excel');
  assert.deepEqual(x.tests, [{ name: 'Excel login', plan: [{ action: 'goto', url: '/login' }, { action: 'click', target: 'the "Sign in" element' }, { action: 'check', expect: 'the page shows "Welcome & hello <b>"' }] }]);
});

test('hostile files: zip bomb, oversize, binary, unknown type, too many tests', () => {
  assert.throws(() => importFile('bomb.xlsx', fx('bomb.xlsx')), ImportError);
  assert.throws(() => importFile('x.csv', Buffer.alloc(2 * 1024 * 1024 + 1, 'a')), /too large/);
  assert.throws(() => importFile('x.ts', Buffer.from('page.goto("/")\u0000')), /text file/);
  assert.throws(() => importFile('x.exe', Buffer.from('hello')), /Unsupported/);
  const many = Array.from({ length: 30 }, (_, i) => `test('t${i}', async ({ page }) => { await page.goto('/${i}'); });`).join('\n').replace(/; \}\);/g, ';\n});').replace(/=> \{ /g, '=> {\n');
  const r = importFile('m.spec.ts', Buffer.from(many)); assert.equal(r.tests.length, 20);
});

test('route: preview is org-scoped; the dashboard imports and saves; names shown as text', { ...needsPg, ...nonRoot }, async () => {
  const port = 4993; const t = await platform({ appUrl: `http://127.0.0.1:${port}`, allowPrivateTargets: true } as any);
  await t.app.listen({ port, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  try {
    const u = await t.user('i@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6520/', maxPages: 1 } })).json();
    const url = `/orgs/${org}/projects/${p.id}/tests/import`;
    assert.equal((await t.as(u).post(url, { filename: 'a.feature', content: 'Scenario: x\n Given I go to "/"' })).json().tests.length, 1);
    const o = await t.user('o@x.io'); assert.equal((await t.as(o).post(url, { filename: 'a.feature', content: 'x' })).statusCode, 404);
    assert.equal((await t.as(u).post(url, { filename: 'a.xlsx', content: fx('bomb.xlsx').toString('base64'), encoding: 'base64' })).statusCode, 400);
    const ctx = await browser.newContext(); const [k, v] = u.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: `http://127.0.0.1:${port}` }]);
    const page = await ctx.newPage(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/app/orgs/${org}/projects/${p.id}`);
    await page.setInputFiles('#import-file', { name: 'evil.feature', mimeType: 'text/plain', buffer: Buffer.from('Scenario: <img src=x onerror=window.__x=1>\n  Given I go to "/"\n  Then I should see "Hi"\n  And I dance\n') });
    await page.locator('#import-preview').waitFor(); assert.match(await page.locator('#import-skipped').innerText(), /line 4/);
    await page.click('#import-add'); await page.locator('#tests-table').waitFor();
    assert.equal(await page.locator('#tests-table strong').first().textContent(), '<img src=x onerror=window.__x=1>');
    assert.equal(await page.evaluate(() => (window as any).__x), undefined);
    assert.equal((await t.as(u).get(`/orgs/${org}/projects/${p.id}`)).json().config.tests[0].plan.length, 2);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await t.app.close(); }
});

// SCOPE-20 bug 2: cy.contains(selector, text) in a check uses the TEXT, not the selector
test('Cypress: cy.contains("h1", "Log in") checks for "Log in"', () => {
  const r = importFile('login.cy.js', Buffer.from(`it('Login page', () => {
  cy.visit('/login');
  cy.contains('h1', 'Log in').should('be.visible');
  cy.contains("button", "Sign in").should('exist');
  cy.contains('Welcome').should('be.visible');
});`));
  assert.deepEqual(r.tests[0].plan, [{ action: 'goto', url: '/login' }, { action: 'check', expect: 'the page shows "Log in"' },
    { action: 'check', expect: 'the page shows "Sign in"' }, { action: 'check', expect: 'the page shows "Welcome"' }]);
});

// SCOPE-20 bug 3: Excel numeric character references (&#10; &#8377; &#x2013;) are decoded; invalid ones and &amp;#65; stay literal
test('Excel: numeric character codes are decoded', () => {
  const x = importFile('entities.xlsx', fx('entities.xlsx'));
  assert.equal(x.tests[0].name, 'Price–check');
  const expect = (x.tests[0].plan.at(-1) as any).expect as string;
  assert.match(expect, /Total ₹1,499\s+incl\. tax/, expect);
  assert.match(expect, /&#65;/, '&amp;#65; is the literal text &#65;');
  assert.match(expect, /&#0; &#1114112;/, 'codes that are not real characters are left as they are');
  assert.doesNotMatch(expect, /&#8377;|&#10;/);
});
