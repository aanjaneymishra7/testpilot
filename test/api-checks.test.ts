/** Phase 2B steps 3-6: every planted bug in the vulnerable stand-in API is found; the correct one stays clean. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { importSpec } from '../src/api-testing/spec.js';
import { ApiClient } from '../src/api-testing/client.js';
import { runApiTests, type ApiTestResult } from '../src/api-testing/checks.js';
import { startStandinApi, standinSpec, TOKENS } from './fixtures/standin-api.js';

const DNS: Record<string, string> = { 'vuln.test': '127.0.0.2', 'good.test': '127.0.0.2' };
const guard = { lookupFn: async (h: string) => [DNS[h] ?? '127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
let vuln: Awaited<ReturnType<typeof startStandinApi>>, good: Awaited<ReturnType<typeof startStandinApi>>;
before(async () => { vuln = await startStandinApi(6001, '127.0.0.2', { vulnerable: true }); good = await startStandinApi(6002, '127.0.0.2', { vulnerable: false }); });
after(async () => { await vuln.close(); await good.close(); });
const identities = [
  { name: 'alice', kind: 'bearer' as const, value: TOKENS.alice },
  { name: 'bob', kind: 'bearer' as const, value: TOKENS.bob },
  { name: 'admin', kind: 'bearer' as const, value: TOKENS.admin },
];
async function run(target: string, mode: 'read-only' | 'active', extra: { maxRequests?: number; rateLimitProbe?: boolean; ids?: typeof identities } = {}) {
  const client = new ApiClient({ targetUrl: target, mode, guard, perHostRps: 200, maxRequests: extra.maxRequests });
  return runApiTests({ model: importSpec(JSON.stringify(standinSpec(target))), client, targetUrl: target, identities: extra.ids ?? identities, mode, rateLimitProbe: extra.rateLimitProbe ?? true });
}
const has = (r: ApiTestResult, type: string, sev: string, re: RegExp) => r.findings.some(f => f.type === type && f.severity === sev && re.test(f.message));

test('vulnerable API (active): every planted bug is found, with evidence', async () => {
  const r = await run('http://vuln.test:6001', 'active');
  const expect: Array<[string, string, RegExp, string]> = [
    ['api-contract', 'major', /GET \/api\/items\/\{id\}.*\$\.id is string, expected integer/, 'schema drift (wrong types)'],
    ['api-contract', 'major', /GET \/api\/users\/\{id\}.*passwordHash is not in the spec/, 'undocumented field'],
    ['api-sensitive-data', 'critical', /passwordHash/, 'sensitive field exposed'],
    ['api-cors', 'critical', /ANY website/, 'CORS reflects origin with credentials'],
    ['api-authz', 'critical', /GET \/api\/orders returns data WITHOUT logging in/, 'missing authentication'],
    ['api-authz', 'critical', /bob can read alice's \/api\/users\/\{id\}/, 'BOLA / IDOR'],
    ['api-authz', 'critical', /normal user alice can use the admin endpoint \/api\/admin\/stats/, 'BFLA'],
    ['api-injection', 'critical', /search.*quote in "q".*database error/, 'SQL error leakage'],
    ['api-injection', 'major', /items.*stack trace/, 'stack trace leakage'],
    ['api-server-error', 'major', /items\/\{id\} crashes \(500\)/, 'crash on bad input'],
    ['api-mass-assignment', 'critical', /PATCH \/api\/users\/\{id\} accepted a privileged field/, 'mass assignment'],
    ['api-rate-limit', 'major', /No rate limiting: 30 failed attempts on \/api\/login/, 'no login rate limit'],
    ['api-headers', 'info', /X-Powered-By: Express/, 'framework disclosure'],
  ];
  const missing = expect.filter(([t, s, re]) => !has(r, t, s, re)).map(x => x[3]);
  assert.deepEqual(missing, [], `not found: ${missing.join(', ')}\n${r.findings.map(f => `${f.severity} ${f.type}: ${f.message}`).join('\n')}`);
  assert.ok(r.findings.every(f => f.type === 'api-performance' || f.evidence.length > 0), 'every finding carries evidence');
  assert.equal(r.findings.filter(f => f.type === 'api-cors').length, 1, 'an API-wide setting is reported once');
  const json = JSON.stringify(r.findings);
  for (const tok of Object.values(TOKENS)) assert.ok(!json.includes(tok), 'no tokens in findings');
});

test('correct API (active): NO false alarms (nothing above "info")', async () => {
  const r = await run('http://good.test:6002', 'active');
  const noisy = r.findings.filter(f => f.severity !== 'info');
  assert.deepEqual(noisy.map(f => `${f.severity} ${f.type}: ${f.message}`), []);
  assert.ok(r.requestsSent > 50, 'it really did test');
});

test('read-only mode: passive findings only; not one write, fuzz payload or rate-limit burst reaches the API', async () => {
  const before = vuln.hits.length;
  const r = await run('http://vuln.test:6001', 'read-only');
  const sent = vuln.hits.slice(before);
  assert.ok(sent.length > 0 && sent.every(h => h.method === 'GET' || h.method === 'HEAD'), JSON.stringify([...new Set(sent.map(h => h.method))]));
  assert.ok(!sent.some(h => /%27|'|7\*7|xxxxxxxxxx/.test(h.path)), 'no fuzz payloads');
  assert.ok(!r.findings.some(f => /api-authz|api-injection|api-mass-assignment|api-rate-limit/.test(f.type)));
  assert.ok(has(r, 'api-sensitive-data', 'critical', /passwordHash/) && has(r, 'api-cors', 'critical', /ANY website/), 'passive checks still work');
});

test('the request budget is a hard ceiling; blocked requests are counted, nothing crashes', async () => {
  const before = vuln.hits.length;
  const r = await run('http://vuln.test:6001', 'active', { maxRequests: 15 });
  assert.ok(r.requestsSent <= 15); assert.ok(vuln.hits.length - before <= 15);
  assert.ok((r.blocked.budget_exhausted ?? 0) > 0);
});

test('works with fewer identities (one user / none): no crash, no guessing other people\'s ids', async () => {
  const one = await run('http://vuln.test:6001', 'active', { ids: [identities[0]], rateLimitProbe: false });
  assert.ok(!one.findings.some(f => /can read/.test(f.message)), 'BOLA needs a second user');
  assert.ok(has(one, 'api-authz', 'critical', /orders returns data WITHOUT logging in/));
  const none = await run('http://vuln.test:6001', 'active', { ids: [], rateLimitProbe: false });
  assert.ok(Array.isArray(none.findings));
});
