/** Downloadable run report: named API tests, website tests, escaping, watermark, real PDF. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importSpec } from '../src/api-testing/spec.js';
import { ApiClient } from '../src/api-testing/client.js';
import { runApiTests } from '../src/api-testing/checks.js';
import { apiTests, webTests, renderReport, writeRunReport } from '../src/report/run-report.js';
import { startStandinApi, standinSpec, TOKENS } from './fixtures/standin-api.js';

const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
let api: Awaited<ReturnType<typeof startStandinApi>>;
before(async () => { api = await startStandinApi(6021, '127.0.0.2', { vulnerable: true }); });
after(async () => { await api.close(); });
const T = 'http://vuln.test:6021';
const ids = [{ name: 'alice', kind: 'bearer' as const, value: TOKENS.alice }, { name: 'bob', kind: 'bearer' as const, value: TOKENS.bob }, { name: 'admin', kind: 'bearer' as const, value: TOKENS.admin }];

test('API checks record named tests with requests, responses and their own issues', async () => {
  const client = new ApiClient({ targetUrl: T, mode: 'active', guard, perHostRps: 200 });
  const r = await runApiTests({ model: importSpec(JSON.stringify(standinSpec(T))), client, targetUrl: T, identities: ids, mode: 'active', rateLimitProbe: true });
  const names = new Set(r.tests.map(t => t.name));
  for (const n of ['Identity setup', 'Contract & security headers', 'Authorised access', 'Authentication required', 'Cross-user access (BOLA)', 'Admin access control', 'Bad input: quote', 'Mass assignment', 'Login rate limit'])
    assert.ok(names.has(n), 'missing test: ' + n);
  const bola = r.tests.find(t => t.name === 'Cross-user access (BOLA)' && t.findings.length)!;
  assert.match(bola.findings[0].message, /bob can read alice's/);
  const rl = r.tests.find(t => t.name === 'Login rate limit')!;
  assert.equal(rl.count, 30); assert.ok(rl.requests.length <= 3, 'evidence is capped');
  const okTest = r.tests.find(t => t.name === 'Authentication required' && !t.findings.length);
  assert.ok(okTest, 'a passing test exists too');
  assert.equal(r.tests.reduce((n, t) => n + t.count, 0), r.requestsSent, 'every request belongs to a test');
  for (const t of r.tests) for (const e of t.requests) assert.ok(!JSON.stringify(e).includes(TOKENS.alice), 'tokens never reach the report');
  const rows = apiTests(r.tests, T);
  assert.ok(rows.some(x => x.status === 'pass') && rows.some(x => x.status === 'fail'));
  assert.equal(rows.find(x => x.name === 'Cross-user access (BOLA)' && x.status === 'fail')!.request!.who, 'bob');
});

test('report HTML: escaped, watermarked, same layout', () => {
  const html = renderReport({ kind: 'API', target: 'https://x.test', runId: 'abcdef123456', when: 'now' },
    [{ name: '<img src=x onerror=alert(1)>', what: '"><script>alert(1)</script>', request: { method: 'GET', url: '/a?<b>' }, response: { status: 200, body: '<svg onload=alert(1)>' }, status: 'fail', notes: [{ severity: 'critical', message: '<script>x</script>' }] }],
    [{ severity: 'critical', type: 'api-authz', message: '<iframe>' }]);
  assert.ok(!/<script>|<img |<svg |<iframe>/i.test(html), 'everything from the run is escaped');
  assert.match(html, /class=wm[^>]*>TestPilot<small>CONFIDENTIAL/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /Test name · what it does.*Request.*Response received.*Result/);
});

test('website run → tests per page and per instruction step', () => {
  const run: any = { pagesVisited: ['https://s.test/', 'https://s.test/b'], requests: [{ url: 'https://s.test/', status: 200 }], journey: [{ n: 1, action: 'check', text: 'Check: shows "Count: 1"', status: 'failed', reason: 'not on the page' }],
    findings: [{ type: 'a11y', severity: 'major', url: 'https://s.test/', message: '[image-alt] Images must have alternative text' }, { type: 'broken-link', severity: 'major', url: 'https://s.test/b', message: '404 from /careers' }, { type: 'mobile', severity: 'minor', url: 'https://s.test/', message: 'scrolls sideways' }] };
  const t = webTests(run);
  assert.equal(t[0].name, 'Instruction step 1'); assert.equal(t[0].status, 'fail');
  assert.equal(t.find(x => x.name === 'Accessibility (WCAG 2.2)' && x.request!.url === 'https://s.test/')!.status, 'fail');
  assert.equal(t.find(x => x.name === 'Page loads cleanly' && x.request!.url === 'https://s.test/')!.status, 'pass');
  assert.equal(t.find(x => x.name === 'Page loads cleanly' && x.request!.url === 'https://s.test/b')!.status, 'fail');
  assert.equal(t.find(x => x.name === 'Mobile layout')!.status, 'fail');
});

test('writes a real PDF and HTML into the run folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tp-rep-'));
  try {
    const files = await writeRunReport(dir, { kind: 'API', target: T, runId: '1234567890', when: 'now' }, [{ name: 'A', what: 'B', status: 'pass', notes: [] }], []);
    assert.equal(files.length, 2);
    assert.equal((await readFile(join(dir, 'TestPilot-report.pdf'))).subarray(0, 5).toString(), '%PDF-');
    assert.match(await readFile(join(dir, 'TestPilot-report.html'), 'utf8'), /TestPilot — API test report/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
