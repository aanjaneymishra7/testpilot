/** Phase 0 regression tests for the round-25 findings (AI journey). Local fixture site + spy AI only. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { executeRun, newRun } from '../src/engine/run.js';
import { AiClient, readAiConfig } from '../src/ai/provider.js';
import { takeAiQuota } from '../src/ai/routes.js';
import { runJourney } from '../src/ai/journey.js';
import { launchBrowser } from '../src/engine/browser.js';
import { freshDb, needsPg } from './helpers/pg.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };
const PASSWORD = 'Zq-unique-P4ss-77';

const hits: string[] = [];
const site = () => http.createServer((q, s) => {
  hits.push(`${q.method} ${q.url}`);
  if (q.method !== 'GET') { s.end('{}'); return; }
  s.setHeader('content-type', 'text/html; charset=utf-8');
  s.end(`<!doctype html><html lang="en"><title>T</title><body>
  <input id="secret" type="password">
  <input id="plain">
  <button onclick="fetch('/mark-a')">Mark</button> <button onclick="fetch('/mark-b')">Mark</button>
  <form method="post" action="/account/delete"><button>Next</button></form>
  <button onclick="fetch('/api/cart',{method:'POST'})">Save cart</button>
  <p>Ready</p></body></html>`);
});
async function spyAi(answer: (system: string, user: string) => string, delayMs = 0) {
  const seen: string[] = [];
  const s = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
    const m = JSON.parse(b).messages; seen.push(b);
    setTimeout(() => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ choices: [{ message: { content: answer(m[0].content, m[1].content) } }] })); }, delayMs);
  }); });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return { ai: new AiClient(readAiConfig({ TP_DEV: '1', AI_PROVIDER: 'openai', AI_API_KEY: 'sk-test-KEY-0123456789abcdef', AI_BASE_URL: `http://127.0.0.1:${(s.address() as any).port}` })!), seen, close: () => { s.closeAllConnections(); s.close(); } };
}
const cfg = (port: number, plan: object[], extra: object = {}) => ({ url: `http://127.0.0.1:${port}/`, maxPages: 1, maxActionsPerPage: 0, allowPrivate: true, outputDir: '/tmp/tp-phase0', plan,
  auth: { loginUrl: '/nologin', otp: 'none', identifier: 'qa@x.io', password: PASSWORD }, ...extra }) as any;
async function withSite<T>(port: number, fn: () => Promise<T>) { const s = site(); await new Promise<void>(r => s.listen(port, '127.0.0.1', r)); try { hits.length = 0; return await fn(); } finally { s.closeAllConnections(); s.close(); } }

test('R25-H1: a typed password never reaches the AI or the stored step text', nonRoot, async () => withSite(6301, async () => {
  const f = await spyAi(() => '-1');
  try {
    const r = await executeRun(cfg(6301, [{ action: 'goto', url: '/' }, { action: 'type', target: 'the secret field', value: '{{password}}' },
      { action: 'type', target: 'the plain field', value: PASSWORD.split('').reverse().join('') }, { action: 'type', target: 'the field', value: 'x' }]), newRun(), { ai: f.ai });
    assert.ok(f.seen.filter(x => /Pick the page element/.test(x) && /input/.test(x)).length, 'an ambiguous TYPE step really sent the field list to the AI');
    for (const x of f.seen) { assert.ok(!x.includes(PASSWORD), 'password sent to the AI'); assert.ok(!x.includes(PASSWORD.split('').reverse().join('')), 'typed value sent to the AI'); }
    assert.ok(!JSON.stringify(r.journey).includes(PASSWORD) && !JSON.stringify(r.findings).includes(PASSWORD));
  } finally { f.close(); }
}));

test('R25-H2: "Next" inside a POST delete form is never submitted, in safe or aggressive mode', nonRoot, async () => withSite(6302, async () => {
  for (const aggressive of [false, true]) {
    hits.length = 0;
    const r = await executeRun(cfg(6302, [{ action: 'goto', url: '/' }, { action: 'click', target: 'the "Next" button' }], { aggressive }), newRun(), {});
    assert.equal(r.journey![1].status, 'skipped', `aggressive=${aggressive}: ${JSON.stringify(r.journey![1])}`);
    assert.ok(!hits.some(h => h.startsWith('POST /account/delete')), 'the delete form was submitted');
  }
}));

test('R25-M1/M2: a step stopped by safe mode is skipped, the rest too, and the journey is not green', nonRoot, async () => withSite(6303, async () => {
  const r = await executeRun(cfg(6303, [{ action: 'goto', url: '/' }, { action: 'click', target: 'the "Save cart" button' }, { action: 'check', expect: 'the page shows "Ready"' }]), newRun(), {});
  assert.deepEqual(r.journey!.map(x => x.status), ['passed', 'skipped', 'skipped'], JSON.stringify(r.journey));
  assert.match(r.journey![1].reason!, /safe mode/);
  assert.ok(r.findings.some(f => f.type === 'journey' && f.severity === 'major' && /did not run/.test(f.message)), 'a major journey finding makes the verdict non-green');
}));

test('R25-M2: instructions that could not run at all give a major finding', nonRoot, async () => withSite(6304, async () => {
  const r = await executeRun({ ...cfg(6304, undefined as any), plan: undefined, instructions: 'open the page and check it says Ready' }, newRun(), {});
  const f = r.findings.find(x => x.type === 'journey');
  assert.ok(f && f.severity === 'major' && /Not run/.test(f.message), JSON.stringify(r.findings));
}));

test('R25-L1: a step that times out is really stopped (its late AI answer is never acted on)', { ...nonRoot, timeout: 90_000 }, async () => withSite(6305, async () => {
  const f = await spyAi((sys, user) => /Pick the page element/.test(sys) ? (/(\d+): <button> Mark/.exec(user)?.[1] ?? '-1') : '-1', 21_000);
  const { browser } = await launchBrowser(); const page = await browser.newPage();
  try {
    const j = await runJourney(page, [{ action: 'goto', url: '/' }, { action: 'click', target: 'the Mark button' }] as any,
      { siteUrl: 'http://127.0.0.1:6305/', ai: f.ai, outDir: '/tmp/tp-phase0-j', secrets: {}, writesBlocked: () => 0, readOnly: true });
    assert.equal(j.steps[1].status, 'error'); assert.match(j.steps[1].reason!, /longer than 20 s/);
    await new Promise(res => setTimeout(res, 4000));
    assert.ok(!hits.some(h => /mark-/.test(h)), 'the step kept running after its time limit: ' + hits.join(','));
  } finally { await browser.close(); f.close(); }
}));

test('R25-L2: run-time AI is reserved from the org allowance; an exhausted allowance is refused', needsPg, async () => {
  const db = await freshDb({ migrate: true });
  const org = (await db.query(`INSERT INTO orgs (name) VALUES ('q') RETURNING id`)).rows[0].id;
  assert.equal(await takeAiQuota(db, org, 'run', 100, 61), true);
  assert.equal(await takeAiQuota(db, org, 'run', 100, 61), false, 'a second full reservation would go over the limit');
  assert.equal(await takeAiQuota(db, org, 'run', 100, 39), true);
  assert.equal((await db.query(`SELECT count(*)::int n FROM ai_usage WHERE org_id = $1 AND kind = 'run'`, [org])).rows[0].n, 100);
  assert.equal(await takeAiQuota(db, org, 'plan', 60), true, 'kinds are counted separately');
});
