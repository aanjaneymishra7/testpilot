/**
 * One API test run: re-imports the stored spec, runs the checks through ApiClient, writes the report, the findings
 * (with redacted evidence) and a Postman collection for CI. Used in-process (dev) and inside the worker container.
 * The allowed hosts come from the PLATFORM (target + the org's verified domains), never from the spec.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunResult, Finding } from '../engine/types.js';
import { isPrivateTarget, type GuardOptions } from '../net/guard.js';
import { importSpec } from './spec.js';
import { ApiClient, type Identity } from './client.js';
import { resolveIdentity } from './auth-flows.js';
import { runApiTests, type ApiFinding } from './checks.js';
import { writeRunReport, apiTests } from '../report/run-report.js';
import { buildRequest } from './examples.js';
import { md } from '../engine/report.js';

export interface ApiRunConfig {
  kind: 'api';
  url: string;                                     // the API base to test (verified for active runs)
  /** org report branding (set by the worker; cleaned again when the report is written) */ brand?: unknown;
  specText: string;
  identities: Identity[];                          // with values (decrypted in the worker only)
  aggressive?: boolean; allowDelete?: boolean; rateLimitProbe?: boolean; maxRequests?: number;
  /** set by the worker from ALLOW_PRIVATE_TARGETS (self-hosted / development) */ allowPrivate?: boolean;
  approvedHosts?: Array<{ host: string; includeSubdomains: boolean }>;
  guard?: GuardOptions;
}

export function hostMatcher(list: Array<{ host: string; includeSubdomains: boolean }> = []) {
  return (h: string) => list.some(d => h === d.host || (d.includeSubdomains && h.endsWith('.' + d.host)));
}

/** SCOPE-20: the website rule, for APIs. Private addresses (your machine, company network) are reachable only when the
 *  server allows them AND the API under test is itself private (testing localhost:3000). A public API never unlocks them,
 *  so its responses can't be used to reach your local services. Cloud metadata stays blocked either way (the guard). */
export async function privateAddressesAllowed(cfg: Pick<ApiRunConfig, 'url' | 'allowPrivate' | 'guard'>): Promise<boolean> {
  return !!cfg.allowPrivate && await isPrivateTarget(cfg.url, cfg.guard ?? {});
}

export async function executeApiRun(cfg: ApiRunConfig, run: RunResult, outRoot: string): Promise<RunResult> {
  const out = join(outRoot, run.id);
  await mkdir(out, { recursive: true, mode: 0o700 });
  run.status = 'running';
  try {
    const model = importSpec(cfg.specText);
    const mode = cfg.aggressive ? 'active' : 'read-only';
    const allowPrivate = await privateAddressesAllowed(cfg);
    const client = new ApiClient({ targetUrl: cfg.url, mode, allowDelete: !!cfg.allowDelete && !!cfg.aggressive, maxRequests: Math.min(cfg.maxRequests ?? 2000, 2000),
      isApprovedHost: hostMatcher(cfg.approvedHosts), guard: cfg.guard, allowPrivate });
    for (const i of cfg.identities) client.addSecrets(i.value);
    // Phase 14: identities that log in by themselves become bearer tokens first
    const identities = await Promise.all(cfg.identities.map(i => resolveIdentity(i, cfg.url, { guard: allowPrivate ? { ...cfg.guard, allowPrivate: true } : cfg.guard, isApprovedHost: hostMatcher(cfg.approvedHosts), secrets: s => client.addSecrets(s) })));
    const knownUsernames = cfg.identities.filter(i => i.kind === 'login').flatMap(i => { try { const b = JSON.parse(i.value ?? '').body ?? {}; const v = b.username ?? b.email ?? b.user ?? b.login; return typeof v === 'string' ? [v] : []; } catch { return []; } });
    const r = await runApiTests({ model, client, targetUrl: cfg.url, identities, mode, rateLimitProbe: !!cfg.rateLimitProbe && !!cfg.aggressive, knownUsernames });
    run.findings = r.findings.map(f => ({ type: f.type as Finding['type'], severity: f.severity, url: f.url ?? cfg.url, message: f.message, evidence: { endpoint: f.endpoint, requests: f.evidence } }));
    if (mode === 'read-only') run.findings.push({ type: 'api-security' as Finding['type'], severity: 'info', url: cfg.url, message: 'Read-only run: authorisation attacks, fuzzing and the rate-limit probe were skipped. Verify the domain and enable aggressive mode to run them.' });
    for (const w of model.warnings.slice(0, 10)) run.findings.push({ type: 'api-validation' as Finding['type'], severity: 'info', url: cfg.url, message: `Spec: ${w}` });
    run.pagesVisited = model.endpoints.slice(0, 500).map(e => e.id);
    run.status = run.findings.some(f => f.severity === 'critical' || f.severity === 'major') ? 'failed' : 'passed';
    // nothing actually reached the API (all blocked / unreachable): that is not a pass
    const blockedN = ['blocked_address', 'host_not_allowed', 'network_error', 'timeout'].reduce((x, k) => x + Number((r.blocked as any)?.[k] || 0), 0);
    if (model.endpoints.length && r.requestsSent - blockedN <= 0) { run.status = 'error';
      run.error = `No request reached the API (${Object.entries(r.blocked ?? {}).map(([k, v]) => `${k}: ${v}`).join(', ') || 'nothing was sent'}), so nothing was tested. Check the URL, that the API is reachable from the internet, and the safety settings.`; }
    run.artifacts = [await writeReport(run, r, out, cfg, model.title), await writeFindings(run, out), await writePostman(model, cfg, out)];
    run.artifacts.push(...await writeRunReport(out, { kind: 'API', brand: cfg.brand as any, target: cfg.url, title: model.title, mode, who: cfg.identities.map(i => i.name).join(', ') || 'none', runId: run.id,
      when: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', extra: [['endpoints', r.endpointsTested], ['requests', r.requestsSent]] },
      apiTests(r.tests, cfg.url), run.findings.map(f => ({ severity: f.severity, type: String(f.type), message: f.message }))));
  } catch (e: any) {
    run.status = 'error'; run.error = String(e?.message ?? e).slice(0, 1000);
  }
  run.finishedAt = new Date().toISOString();
  return run;
}

async function writeReport(run: RunResult, r: Awaited<ReturnType<typeof runApiTests>>, out: string, cfg: ApiRunConfig, title: string) {
  const L = [`# API test report: ${md(title)}`, '', `**Target:** ${md(cfg.url)}  `, `**Mode:** ${cfg.aggressive ? 'active' : 'read-only'}  `,
    `**Endpoints:** ${r.endpointsTested} · **Requests sent:** ${r.requestsSent}${Object.keys(r.blocked).length ? ` · **Blocked by safety rules:** ${Object.entries(r.blocked).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}`, '', '## Findings', ''];
  const order = { critical: 0, major: 1, minor: 2, info: 3 } as Record<string, number>;
  for (const f of [...run.findings].sort((a, b) => order[a.severity] - order[b.severity])) L.push(`- **${f.severity}** ${md(f.message)}`);
  const file = join(out, 'api-report.md'); await writeFile(file, L.join('\n'), { mode: 0o600 }); return file;
}
async function writeFindings(run: RunResult, out: string) {
  const file = join(out, 'api-findings.json'); await writeFile(file, JSON.stringify(run.findings, null, 2), { mode: 0o600 }); return file;
}
/** A Postman collection to re-run in CI (newman). Credentials are {{variables}}, never values. */
async function writePostman(model: ReturnType<typeof importSpec>, cfg: ApiRunConfig, out: string) {
  const item = model.endpoints.slice(0, 500).map(e => {
    const req = buildRequest(e, cfg.url);
    const path = new URL(req.url).pathname + new URL(req.url).search;
    return { name: e.id, request: { method: e.method, header: [...Object.entries(req.headers).map(([key, value]) => ({ key, value })), ...(e.requiresAuth !== false ? [{ key: 'Authorization', value: 'Bearer {{token}}' }] : [])],
      url: '{{baseUrl}}' + path, ...(req.body ? { body: { mode: 'raw', raw: req.body } } : {}) },
      event: [{ listen: 'test', script: { exec: ['pm.test("no server error", () => pm.expect(pm.response.code).to.be.below(500));'] } }] };
  });
  const coll = { info: { name: `TestPilot regression: ${model.title}`, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [{ key: 'baseUrl', value: cfg.url }, { key: 'token', value: '' }], item };
  const file = join(out, 'api-regression.postman.json'); await writeFile(file, JSON.stringify(coll, null, 2), { mode: 0o600 }); return file;
}
