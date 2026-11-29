import { resolveDevices } from '../visual/devices.js';
import { assertEngineAllowed } from './engines.js';
import { crossEngineFindings } from './cross-engine.js';
import { auditPage } from '../a11y/audit.js';
import type { AiClient } from '../ai/provider.js';
import { makePlan, vetPlan, type VettedStep } from '../ai/plan.js';
import { JOURNEY_LIMITS } from '../ai/journey.js';
import { runJourney } from '../ai/journey.js';
import { keyboardCheck } from '../a11y/keyboard.js';
import { engineSupportsDevices } from '../visual/capture.js';
const resolveDevicesSafe = (v: unknown) => { try { return resolveDevices(v); } catch { return []; } };
import { makeCapturer, cleanMasks, cleanViewports, type Shot } from '../visual/capture.js';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdir, readdir, chmod } from 'node:fs/promises';
import { redactRun, registerSecret } from './redact.js';
import { untestedSiblings, validateApiOrigins, isPrivateTarget, guardedFetch } from '../net/guard.js';
import { explore, type ExploreDeps } from './explorer.js';
import { fuzzApis } from './apiFuzz.js';
import { generateTests } from './generate.js';
import { writeReport } from './report.js';
import { testForms } from './formValidation.js';
import { checkForms, FORM_CHECK_LIMITS } from './formChecks.js';
import * as Q from './quality.js';
import { KnowledgeBase } from './knowledge.js';
import { checkOtpSecurity } from '../otp/security.js';
import { TestInbox } from '../otp/inbox.js';
import type { RunConfig, RunResult } from './types.js';

let shared: Promise<TestInbox> | null = null;
/** One long-lived test inbox per process (concurrent runs used to each bind SMTP_PORT and crash the server). */
export function sharedInbox(): Promise<TestInbox> {
  if (!shared) {
    const ib = new TestInbox(process.env.INBOX_DOMAIN);
    shared = ib.listen(Number(process.env.SMTP_PORT ?? 2525), process.env.SMTP_HOST ?? '127.0.0.1').then(() => ib, e => { shared = null; throw e; });
  }
  return shared;
}

export function newRun(): RunResult {
  return { id: randomUUID(), startedAt: new Date().toISOString(), status: 'queued', pagesVisited: [], findings: [], requests: [], steps: [], artifacts: [] };
}

/** Fills auth config from knowledge files (url: * or the login page) when not given explicitly. */
export function authFromKnowledge(cfg: RunConfig, kb: KnowledgeBase): RunConfig['auth'] {
  const g = kb.fields(cfg.auth?.loginUrl ?? cfg.url);
  const loginUrl = cfg.auth?.loginUrl ?? (g.loginUrl ? new URL(g.loginUrl, cfg.url).href : undefined);
  if (!loginUrl) return cfg.auth;
  const k = { ...g, ...kb.fields(loginUrl) };
  const cred = kb.credentials(loginUrl);
  return {
    loginUrl,
    // credentials only from knowledge files bound to this site (`site: staging.myapp.com`); never from site-less files
    identifier: cfg.auth?.identifier ?? cred.email ?? cred.phone ?? cred.username,
    password: cfg.auth?.password ?? cred.password,
    otp: cfg.auth?.otp ?? (k.otp as any) ?? 'none',
    totpSecret: cfg.auth?.totpSecret ?? cred.totpSecret,
    successUrlPattern: cfg.auth?.successUrlPattern ?? k.successUrl,
    otpFrom: cfg.auth?.otpFrom ?? k.otpFrom,
  };
}

export async function executeRun(cfg: RunConfig, result = newRun(), deps: ExploreDeps & { ai?: AiClient } = {}): Promise<RunResult> {
  result.status = 'running';
  const out = resolve(cfg.outputDir ?? 'output', result.id);
  const shots = join(out, 'screenshots');
  const visualShots: Shot[] = []; const mobileFindings: RunResult['findings'] = []; const a11yFindings: RunResult['findings'] = [];
  const capture = cfg.visual ? makeCapturer(out, cleanViewports(cfg.visual.viewports), cleanMasks(cfg.visual.masks), visualShots, (() => { try { return resolveDevices(cfg.visual!.devices); } catch { return []; } })(), mobileFindings, undefined, cfg.a11y) : undefined;
  if (cfg.visual) result.visualShots = visualShots;
  try {
    await mkdir(out, { recursive: true, mode: 0o700 });
    await mkdir(shots, { recursive: true, mode: 0o700 });
  } catch (e: any) {
    result.status = 'error'; result.error = `Cannot create output folder ${out}: ${e.code ?? e.message}`; result.finishedAt = new Date().toISOString();
    return result;
  }
  let otpCode: string | undefined; const extraOtps: string[] = [];
  let inbox: TestInbox | undefined;
  try {
    const kb = await KnowledgeBase.load(cfg.knowledgeDir ?? 'knowledge');
    const kf = kb.fields(cfg.url);
    cfg = { ...cfg, auth: authFromKnowledge(cfg, kb), apiOrigins: validateApiOrigins(cfg.apiOrigins ?? (kf.apiOrigins ? kf.apiOrigins.split(',').map(x => x.trim()).filter(Boolean) : [])) };
    registerSecret(result, cfg.auth?.password, cfg.auth?.totpSecret);
    if (cfg.auth?.otp === 'email' && !deps.email) inbox = await sharedInbox(); // ONE inbox per process; each run uses its own random address
    // Private addresses (your machine, company network) are only reachable when the SITE UNDER TEST is itself private
    // (testing localhost:3000). Testing a public site, they're blocked: its pages could otherwise read your local services.
    if (cfg.allowPrivate) {
      const targets = [cfg.url, cfg.auth?.loginUrl].filter((x): x is string => !!x);
      const privateTarget = (await Promise.all(targets.map(t => isPrivateTarget(t, deps.guard)))).some(Boolean);
      if (!privateTarget) {
        cfg = { ...cfg, allowPrivate: false };
        result.findings.push({ type: 'http-error', severity: 'info', url: cfg.url, message: 'The site under test is public, so private/internal addresses (your own machine, company network, cloud metadata) were blocked for this run.' });
      }
    }
    const qualityFindings: typeof result.findings = []; const perfSamples: Q.PerfSample[] = []; const seoSeen = { titles: new Map<string, string>(), descs: new Map<string, string>() }; const siteChecked = { seo: false, security: false }; const cookieSeen = new Set<string>(); const redirSeen = new Set<string>();
    const formFindings: typeof result.findings = []; const formBudget = { forms: FORM_CHECK_LIMITS.formsPerRun };
    const { otp } = await explore(cfg, result, {
      email: deps.email ?? inbox, sms: deps.sms, shotsDir: shots, videoDir: process.env.TESTPILOT_VIDEO ? join(out, 'video') : undefined,
      notes: url => kb.notes(url),
      // Phase 9: plain-language instructions run first, in the same guarded (and logged-in) page
      journey: cfg.plan || cfg.instructions || cfg.tests?.length ? async (page, tools) => {
        const budget = { ai: JOURNEY_LIMITS.aiCalls, deadline: Date.now() + JOURNEY_LIMITS.totalMs };
        const secrets = { identifier: cfg.auth?.identifier, email: cfg.auth?.identifier, password: cfg.auth?.password, otp: tools.otp };
        result.journey = [];
        if (cfg.plan || cfg.instructions) await (async () => {
        let steps = cfg.plan as VettedStep[] | undefined;
        if (!steps) {
          if (!deps.ai) { result.findings.push({ type: 'journey', severity: 'major', url: cfg.url, message: '[instructions] Not run: no AI was available for this run (not set up on the server, or the hourly AI allowance of the organisation for runs is used up).' }); return; }
          try { result.aiCalls = 1; steps = (await makePlan(deps.ai, cfg.instructions!, cfg.url)).steps; }
          catch (e: any) { result.findings.push({ type: 'journey', severity: 'major', url: cfg.url, message: `[instructions] Not run: ${String(e?.message ?? e).slice(0, 200)}` }); return; }
        } else steps = vetPlan(steps.map(({ blocked, ...s }) => s), cfg.url).steps;   // vetted again right before running
        const j = await runJourney(page, steps, { siteUrl: cfg.url, ai: deps.ai, outDir: out, readOnly: !cfg.aggressive, writesBlocked: tools.writesBlocked, secrets, budget });
        result.journey!.push(...j.steps); result.findings.push(...j.findings); result.aiCalls = (result.aiCalls ?? 0) + j.aiCalls;
        })();
        // Phase 10: each named test starts fresh from the site's start page and has its own pass/fail
        for (const [i, t] of (cfg.tests ?? []).slice(0, 20).entries()) {
          await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
          const steps = vetPlan(t.plan.map(({ blocked, ...s }: any) => s), cfg.url).steps;
          const j = await runJourney(page, steps, { siteUrl: cfg.url, ai: deps.ai, outDir: out, readOnly: !cfg.aggressive, writesBlocked: tools.writesBlocked, secrets, budget, testName: t.name, testIndex: i + 1 });
          result.journey!.push(...j.steps); result.findings.push(...j.findings); result.aiCalls = (result.aiCalls ?? 0) + j.aiCalls;
        }
        if (!result.journey!.length) result.journey = undefined;
      } : undefined,
      onPage: (cfg.formValidation || cfg.formChecks || cfg.visual || cfg.a11y || cfg.performance || cfg.seo || cfg.contentChecks || cfg.securityChecks) ? async (page, tools) => {
        if (cfg.performance) { const p = await Q.checkPerformance(page); if (p.sample) perfSamples.push(p.sample); qualityFindings.push(...p.findings); }   // first: timings of the untouched page
        if (cfg.a11y) a11yFindings.push(...await auditPage(page, cfg.a11y), ...(cfg.a11y.keyboard === false ? [] : await keyboardCheck(page)));   // before anything else touches the page
        if (cfg.seo) qualityFindings.push(...await Q.checkSeo(page, null, seoSeen));
        if (cfg.contentChecks) qualityFindings.push(...await Q.checkContent(page));
        if (cfg.securityChecks) {
          if (!siteChecked.security) { siteChecked.security = true; qualityFindings.push(...Q.checkHeaders(page.url(), await Q.pageHeaders(page)), ...await Q.checkExposedFiles(page)); }
          qualityFindings.push(...Q.checkMixedContent(page.url(), await Q.resourceUrls(page)), ...await Q.checkCookies(page, cookieSeen),
            ...await Q.checkOpenRedirects(page, redirSeen, url => guardedFetch(url, { method: 'GET', signal: AbortSignal.timeout(10_000) }, { allowPrivate: cfg.allowPrivate, ...deps.guard }, 0, 64 * 1024)));
          for (const x of await Q.checkLibraries(page)) if (!qualityFindings.some(y => y.message === x.message)) qualityFindings.push(x);
        }
        if (cfg.seo && !siteChecked.seo) { siteChecked.seo = true; qualityFindings.push(...await Q.checkSiteSeo(page)); }
        if (cfg.visual) await capture!(page, tools);
        if (cfg.formValidation) formFindings.push(...await testForms(page, shots, 20, { aggressive: cfg.aggressive }));
        else if (cfg.formChecks) formFindings.push(...await checkForms(page, { pageUrl: page.url(), budget: formBudget, writesBlocked: tools.writesBlocked ?? (() => 0) }));
      } : undefined,
      ...deps,
    });
    otpCode = otp?.code;
    // Phase 5: the same pages on the other engines, screenshots + mobile checks only (no form tests, no writes beyond login).
    for (const e of (cfg.visual?.engines ?? []).filter((x, i, a) => x !== 'chromium' && a.indexOf(x) === i)) {
      result.engineRuns ??= {};
      // an engine the gate refuses is "skipped": nothing to compare
      try { assertEngineAllowed(e); } catch (err: any) { result.engineRuns[e] = { pagesVisited: [], findings: [], error: err.message, skipped: true }; result.findings.push({ type: 'page-crash', severity: 'info', url: cfg.url, message: `${e} skipped: ${err.message}` }); continue; }
      const scratch = newRun(); const engFindings: RunResult['findings'] = [];
      const cap = makeCapturer(out, cleanViewports(cfg.visual!.viewports), cleanMasks(cfg.visual!.masks), visualShots, (() => { try { return resolveDevices(cfg.visual!.devices); } catch { return []; } })(), engFindings, e, cfg.a11y);
      try {
        const r2 = await explore({ ...cfg, engine: e, aggressive: false, formValidation: false, apiFuzz: false, maxActionsPerPage: 0 }, scratch,
          { email: deps.email ?? inbox, sms: deps.sms, notes: url => kb.notes(url), onPage: async (page, tools) => { if (cfg.a11y) engFindings.push(...await auditPage(page, cfg.a11y, `[${e}] `), ...(cfg.a11y.keyboard === false ? [] : await keyboardCheck(page, `[${e}] `))); await cap(page, tools); }, guard: deps.guard, chromeArgs: deps.chromeArgs });
        if (r2.otp?.code) extraOtps.push(r2.otp.code);   // redacted from the stored result like the main login's code
      } catch (err: any) { scratch.error = err.message; }
      if (!engineSupportsDevices(e) && resolveDevicesSafe(cfg.visual?.devices).length) engFindings.push({ type: 'mobile', severity: 'info', url: cfg.url, message: `[${e}] Device profiles were skipped: ${e} can't emulate phones/tablets.` });
      result.engineRuns[e] = { pagesVisited: scratch.pagesVisited, findings: [...scratch.findings, ...engFindings], ...(scratch.error ? { error: scratch.error } : {}) };
      // Round 20: a crash is NOT a skip. Its missing screenshots count as regressions (compare.ts) and it's a major finding,
      // so a site can't hide its own Firefox/WebKit regressions by making that engine fail part-way.
      if (scratch.error) result.findings.push({ type: 'page-crash', severity: 'major', url: cfg.url, message: `${e} run did not complete: ${String(scratch.error).slice(0, 200)}` });
    }
    result.findings.push(...formFindings, ...mobileFindings, ...a11yFindings, ...qualityFindings);
    if (perfSamples.length) result.perf = perfSamples.slice(0, 300);
    if (result.engineRuns) result.findings.push(...crossEngineFindings(result, result.engineRuns));   // Phase 5: engine-only problems
    if (otp && cfg.otpSecurity !== false) result.findings.push(...await checkOtpSecurity(otp, result.requests, { guard: { allowPrivate: cfg.allowPrivate, ...deps.guard }, extraOrigins: cfg.apiOrigins, aggressive: cfg.aggressive }));
    for (const o of untestedSiblings(result.requests.map(r => r.url), cfg.url, cfg.apiOrigins)) {
      result.findings.push({ type: 'auth', severity: 'minor', url: o, message: `The app calls ${o}, which was NOT tested (API fuzzing / OTP checks only touch the app's own origin). If it belongs to you, add "apiOrigins: ${o}" to a knowledge file.` });
    }
    if (cfg.apiFuzz) result.findings.push(...await fuzzApis(result.requests, new URL(cfg.url).origin, { allowPrivate: cfg.allowPrivate, ...deps.guard }, cfg.apiOrigins, cfg.aggressive));
    result.findings = dedupeFindings(result.findings);
    result.status = result.findings.some(f => f.severity === 'critical' || f.severity === 'major') ? 'failed' : 'passed';
  } catch (e: any) {
    result.status = 'error'; result.error = e.message;
  } finally {
  }
  result.finishedAt = new Date().toISOString();
  // From here on only the redacted copy exists: on disk, in the API, and in memory.
  const safe = redactRun(result, [otpCode, ...extraOtps, cfg.auth?.password, cfg.auth?.totpSecret, deps.ai?.cfg.apiKey, ...(cfg.sessionCookies ?? []).map(c => c.value)]);
  Object.assign(result, safe);
  result.artifacts = [...result.artifacts.filter(Boolean), ...await generateTests(result, out), await writeReport(result, out)];
  await lockDown(out);
  return result;
}

/** Collapses identical findings (same type + message) into one with a count. */
export function dedupeFindings(fs: RunResult['findings']): RunResult['findings'] {
  const m = new Map<string, RunResult['findings'][number] & { count?: number }>();
  for (const f of fs) {
    const k = `${f.type}|${f.message}`;
    const ex = m.get(k);
    if (ex) { ex.count = (ex.count ?? 1) + 1; if (!ex.locations!.includes(f.url)) ex.locations!.push(f.url); }
    else m.set(k, { ...f, locations: [f.url] });
  }
  return [...m.values()].map(f => f.count ? { ...f, message: `${f.message} (x${f.count})` } : f);
}

/** Owner-only permissions on everything a run wrote (dirs 700, files 600). */
async function lockDown(dir: string) {
  await chmod(dir, 0o700).catch(() => {});
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await lockDown(p); else await chmod(p, 0o600).catch(() => {});
  }
}
