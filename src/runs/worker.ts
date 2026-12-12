/**
 * Workers pull queued runs from Postgres and execute them.
 *  - Claim: FOR UPDATE SKIP LOCKED (many workers, each run taken once); at most PER_ORG_RUNNING per org at a time
 *    (one customer can't occupy every worker).
 *  - Heartbeat every 10 s; cancellation requests are picked up on the heartbeat and abort the run.
 *  - Results are written ONLY if the run is still 'running' with the attempt this worker claimed (fencing): a worker that
 *    was presumed dead can't overwrite anything later.
 *  - Reaper: a run whose heartbeat stopped (worker crashed / machine died) becomes 'error'. It is NOT retried
 *    automatically: active tests must never run twice by accident.
 *  - Test credentials are decrypted only in memory for the run and wiped from the row when it ends.
 */
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import type { RunConfig, RunResult } from '../engine/types.js';
import { newRun } from '../engine/run.js';
import type { OtpSource } from '../otp/inbox.js';
import type { SecretBox } from '../platform/secrets.js';
import { scanRunFiles, contentTypeFor, regionProxies } from './service.js';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { compareWithBaseline } from '../visual/compare.js';
import { writeRunReport, webTests } from '../report/run-report.js';
import { Mutes, matches } from '../visual/mutes.js';
import { perfRegressions } from '../engine/quality.js';
import { learnSpec } from '../api-testing/learn.js';
import { ApiSpecs } from '../api-testing/specs-service.js';
import { RUN_AI_LIMITS, reserveRunAi, refundRunAi } from '../ai/routes.js';

export interface ExecContext { outRoot: string; signal: AbortSignal; email?: OtpSource; /** Phase 9: only for runs with instructions/plan */ ai?: import('../ai/provider.js').AiConfig; }
/** Runs one test run. Must write files to <outRoot>/<run.id>/ and resolve with the (redacted) result. */
export type Executor = (cfg: RunConfig, run: RunResult, ctx: ExecContext) => Promise<RunResult>;

export interface WorkerOptions {
  executor: Executor;
  outRoot: string;
  /** Phase 9: AI settings handed to runs that have instructions (never stored with the run). */
  ai?: import('../ai/provider.js').AiConfig;
  /** Per-run hosted inbox (step 7). Given the claimed run, returns its OTP source and a cleanup function. */
  inboxFor?: (run: { id: string; orgId: string }) => Promise<{ source: OtpSource; done: () => Promise<void> } | undefined>;
  heartbeatMs?: number;
  perOrgRunning?: number;
  allowPrivateTargets?: boolean;
  /** Is this org still verified for active tests on this URL? Checked right before an active run starts (fail closed if absent). */
  approve?: (orgId: string, url: string) => Promise<boolean>;
  /** Called after a run is fully finished and compared (e.g. GitHub status + PR comment). Errors are logged, never fatal. */
  onFinished?: (runId: string, orgId: string) => Promise<void>;
  /** API runs: the org's verified hosts (the only hosts besides the target an API run may call). */
  verifiedHosts?: (orgId: string) => Promise<Array<{ host: string; includeSubdomains: boolean }>>;
  /** Tests only: DNS stand-ins for API runs. */
  apiGuard?: import('../net/guard.js').GuardOptions;
  now?: () => Date;
}
const ACTIVE = ['aggressive', 'apiFuzz', 'formValidation', 'insecureTls'] as const;

const MAX_FINDINGS = 1000;

export class Worker {
  readonly id = `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`.slice(0, 200);
  private stopping = false;
  private ac: AbortController | null = null;
  private current: Promise<unknown> | null = null;
  constructor(private db: Db, private box: SecretBox, private o: WorkerOptions) {}
  private now() { return this.o.now?.() ?? new Date(); }

  /** Claims the oldest queued run (fairly: skips orgs already at their running cap). */
  async claim() {
    // Claims are serialised by a short transaction lock, so the per-org running cap is exact even when many
    // workers claim at the same moment (the count below can't be read by two claimers at once).
    return withTx(this.db, async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(815200002)`);
    const r = await tx.query(`UPDATE runs SET status = 'running', started_at = $1, heartbeat_at = $1, attempts = attempts + 1, worker_id = $2
      WHERE id = (
        SELECT q.id FROM runs q
        WHERE q.status = 'queued' AND coalesce(q.config->>'selfHosted', 'false') <> 'true'   -- Phase 14: those go to the org's own runner
          AND NOT EXISTS (SELECT 1 FROM orgs o WHERE o.id = q.org_id AND o.suspended_at IS NOT NULL)   -- SCOPE-12
          AND (SELECT count(*) FROM runs x WHERE x.org_id = q.org_id AND x.status = 'running') < $3
        ORDER BY q.created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, org_id, kind, api_spec_id, project_id, config, secrets_enc, attempts`, [this.now(), this.id, this.o.perOrgRunning ?? 2]);
    return r.rows[0] as { id: string; org_id: string; kind: 'web' | 'api'; api_spec_id: string | null; project_id: string | null; config: any; secrets_enc: Buffer | null; attempts: number } | undefined;
    });
  }

  /** Claims and executes one run. Returns false if the queue was empty. */
  async runOnce(): Promise<boolean> {
    // round 28: the claim is part of the tracked work, so stop() also waits for a claim in flight
    const p = (async () => {
      const job = await this.claim();
      if (!job) return false;
      if (this.stopping) {   // claimed after shutdown began: nothing has run yet, so it goes back to the queue untouched
        await this.db.query(`UPDATE runs SET status = 'queued', started_at = NULL, heartbeat_at = NULL, worker_id = NULL WHERE id = $1 AND attempts = $2 AND status = 'running'`, [job.id, job.attempts]);
        return true;
      }
      await this.execute(job); return true;
    })();
    this.current = p;
    try { return await p; } finally { if (this.current === p) this.current = null; }
  }

  private async execute(job: NonNullable<Awaited<ReturnType<Worker['claim']>>>) {
    const ac = new AbortController(); this.ac = ac;
    const fence = [job.id, job.attempts] as const;
    const beat = setInterval(async () => {
      try {
        const r = (await this.db.query(`UPDATE runs SET heartbeat_at = $3 WHERE id = $1 AND attempts = $2 AND status = 'running' RETURNING cancel_requested`, [...fence, this.now()])).rows[0];
        if (!r || r.cancel_requested) ac.abort(new Error(r ? 'cancelled' : 'lost'));
      } catch { /* DB blip: try again next beat */ }
    }, this.o.heartbeatMs ?? 10_000);
    beat.unref?.();
    let inbox: Awaited<ReturnType<NonNullable<WorkerOptions['inboxFor']>>>;
    const run = newRun(); run.id = job.id;
    let result: RunResult | undefined; let error: string | undefined; let aiRes: Awaited<ReturnType<Worker['aiFor']>>; let execAborted = false;
    try {
      // Verification may have been lost since submission (domain removed, record deleted): check again now.
      const targets = [job.config.url, job.config.auth?.loginUrl].filter(Boolean) as string[];
      const wantsActive = ACTIVE.some(f => job.config[f]);
      if (wantsActive || job.config.otpSecurity) {
        let ok = !!this.o.approve;
        if (ok) for (const t of targets) if (!(await this.o.approve!(job.org_id, t))) ok = false;
        if (!ok && wantsActive) throw new Error('The domain is no longer verified for active tests (it was removed or its verification lapsed). Verify it again, then start the run again.');
        if (!ok) job.config = { ...job.config, otpSecurity: false };
      }
      const secrets = job.secrets_enc ? this.box.open(job.id, job.secrets_enc) : {};
      if (job.kind === 'api') {
        const specText = job.api_spec_id ? (await this.db.query(`SELECT spec_text FROM api_specs WHERE id = $1 AND org_id = $2`, [job.api_spec_id, job.org_id])).rows[0]?.spec_text : undefined;
        if (!specText) throw new Error('The API spec for this run was deleted');
        const values: Record<string, string> = secrets.identities ?? {};
        const brand = (await this.db.query(`SELECT report_brand FROM orgs WHERE id = $1`, [job.org_id])).rows[0]?.report_brand ?? undefined;
        const apiCfg = { ...job.config, kind: 'api', specText, guard: this.o.apiGuard, brand, allowPrivate: !!this.o.allowPrivateTargets,   // SCOPE-20: same switch as website runs
          identities: (job.config.identities ?? []).map((i: any) => ({ ...i, value: values[i.name] })),
          approvedHosts: (await this.o.verifiedHosts?.(job.org_id)) ?? [] };
        result = await Promise.race([
          this.o.executor(apiCfg as any, run, { outRoot: this.o.outRoot, signal: ac.signal }),
          new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(ac.signal.reason), { once: true })),
        ]);
      } else {
      const { sessionCookies, ...authSecrets } = secrets as any;
      const cfg: RunConfig = { ...job.config, auth: job.config.auth ? { ...job.config.auth, ...authSecrets } : undefined, ...(sessionCookies ? { sessionCookies } : {}), ...(job.config.region ? { upstreamProxy: regionProxies()[job.config.region] } : {}),
        allowPrivate: !!this.o.allowPrivateTargets, outputDir: this.o.outRoot, knowledgeDir: '/nonexistent', headless: true };
      if (cfg.auth?.otp === 'email') {
        inbox = await this.o.inboxFor?.({ id: job.id, orgId: job.org_id });
        if (!inbox) throw new Error('Email OTP needs the hosted inbox, which is not configured on this server');
      }
      if ((cfg as any).instructions || (cfg as any).plan || (cfg as any).tests?.length) aiRes = await this.aiFor(job, cfg);
      result = await Promise.race([
        this.o.executor(cfg, run, { outRoot: this.o.outRoot, signal: ac.signal, email: inbox?.source, ...(aiRes ? { ai: aiRes.ai } : {}) }),
        new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(ac.signal.reason), { once: true })),
      ]);
      }
      execAborted = ac.signal.aborted;   // round 28: only an abort DURING execution cancels; later ones (report, mutes) don't
    } catch (e: any) {
      execAborted = ac.signal.aborted;
      error = String(e?.message ?? e).slice(0, 2000);
    } finally {
      await inbox?.done().catch(() => {});
    }
    if (aiRes?.reserved) await this.refundAi(job.org_id, aiRes.reserved, result?.aiCalls);
    if (aiRes?.denied && result) result.findings.push({ type: 'journey', severity: 'major', url: String(job.config.url ?? ''), message: `[instructions] Ran without AI: this organisation has used its hourly AI allowance for runs (${RUN_AI_LIMITS.perOrgPerHour} calls). Try again later or ask the operator to raise TP_RUN_AI_PER_HOUR.` });
    if (result?.perf?.length && !error && (job as any).project_id) {   // Phase 11: pages clearly slower than in this project's previous run
      const prev = (await this.db.query(`SELECT summary->'perf' AS perf FROM runs WHERE project_id = $1 AND org_id = $2 AND id <> $3 AND status IN ('passed', 'failed') AND summary ? 'perf' ORDER BY finished_at DESC LIMIT 1`, [(job as any).project_id, job.org_id, job.id]).catch(() => ({ rows: [] }))).rows[0]?.perf;
      if (Array.isArray(prev)) result.findings.push(...perfRegressions(result.perf, prev));
    }
    if (result && !error && (job as any).project_id) await this.applyMutes(job.org_id, (job as any).project_id, result).catch(e => console.error(`[testpilot] mute rules failed for ${job.id}: ${e?.message ?? e}`));
    await this.finish(job, result, execAborted ? String((ac.signal.reason as any)?.message) : undefined, error);
    clearInterval(beat);   // after the report (written in finish): the heartbeat keeps the run alive while the PDF is written
  }

  /** AI for this run's instructions, only if the org's hourly allowance covers the most the run could use. */
  /** Phase 10: project mute rules mark findings; a run whose only serious findings are muted passes. */
  private async applyMutes(orgId: string, projectId: string, result: RunResult) {
    const rules = await new Mutes(this.db).active(orgId, projectId, this.now()); if (!rules.length) return;
    for (const f of result.findings) { const r = rules.find(x => matches(x, f, this.now())); if (r) (f as any).mutedBy = r.id; }
    if (result.status === 'failed' && !result.findings.some(f => (f.severity === 'critical' || f.severity === 'major') && !(f as any).mutedBy)) result.status = 'passed';
  }
  private async aiFor(job: { org_id: string }, cfg: any) { return reserveRunAi(this.db, job.org_id, cfg, this.o.ai); }
  private async refundAi(orgId: string, reserved: number, used: number | undefined) { await refundRunAi(this.db, orgId, reserved, used).catch(() => {}); }
  private async finish(job: { id: string; org_id: string; attempts: number }, result: RunResult | undefined, aborted: string | undefined, error: string | undefined) {
    await this.finishRow(job, result, aborted, error);
    // Phase 3: compare a finished project run with its baseline (host side, after the results are stored).
    const p = (await this.db.query(`SELECT project_id, status FROM runs WHERE id = $1 AND org_id = $2 AND attempts = $3`, [job.id, job.org_id, job.attempts]).catch(() => ({ rows: [] as any[] }))).rows[0];
    if (p?.project_id && (p.status === 'passed' || p.status === 'failed'))
      await compareWithBaseline(this.db, this.o.outRoot, job.id, job.org_id, p.project_id).catch(async e => {
        console.error(`[testpilot] baseline comparison failed for run ${job.id}: ${e?.message ?? e}`);
        // fail closed: CI must never pass because the comparison couldn't run
        await this.db.query(`UPDATE runs SET verdict = 'regressions', error = left(coalesce(error || '; ', '') || $3, 2000) WHERE id = $1 AND org_id = $2`, [job.id, job.org_id, 'Baseline comparison failed: ' + String(e?.message ?? e)]).catch(() => {});
      });
    // Phase 14: API testing without a spec: the site's own API calls become a spec in this org (structure only)
    if (result && (job as any).config?.learnApi && (job as any).kind !== 'api' && result.requests?.length) {
      try { const l = learnSpec(String((job as any).config.url), result.requests);
        const host = new URL(String((job as any).config.url)).host;
        const prev = l && (await this.db.query(`SELECT spec_text FROM api_specs WHERE org_id = $1 AND title = $2 ORDER BY created_at DESC LIMIT 1`, [job.org_id, `Learned from ${host}`])).rows[0];
        let same = false; try { same = !!prev && JSON.stringify(JSON.parse(prev.spec_text).paths) === JSON.stringify((l as any).spec.paths); } catch {}
        if (l && !same) await new ApiSpecs(this.db).create(job.org_id, null, `Learned ${new URL(String((job as any).config.url)).host} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, JSON.stringify(l.spec)); }
      catch (e: any) { console.error(`[testpilot] learning the API failed for ${job.id}: ${e?.message ?? e}`); }
    }
    // Phase 13: the website report is written AFTER the baseline comparison, so it includes the verdict and visual changes
    if (result && (job as any).kind !== 'api' && p && (p.status === 'passed' || p.status === 'failed' || !p.project_id)) await this.writeReport(job as any, result).catch(e => console.error(`[testpilot] report failed for ${job.id}: ${e?.message ?? e}`));
    await this.o.onFinished?.(job.id, job.org_id).catch(e => console.error(`[testpilot] after-run report failed for ${job.id}: ${e?.message ?? e}`));
  }

  private async writeReport(job: { id: string; org_id: string; config: any }, r: RunResult) {
    const row = (await this.db.query(`SELECT r.status, r.verdict, o.report_brand FROM runs r JOIN orgs o ON o.id = r.org_id WHERE r.id = $1 AND r.org_id = $2`, [job.id, job.org_id])).rows[0];
    if (!row || !['passed', 'failed'].includes(row.status)) return;
    const diffs = (await this.db.query(`SELECT key, kind, status, ratio FROM run_diffs WHERE run_id = $1 AND org_id = $2 AND status <> 'unchanged' ORDER BY key LIMIT 300`, [job.id, job.org_id])).rows;
    const live = r.findings.filter(f => !(f as any).mutedBy);
    const files = await writeRunReport(join(this.o.outRoot, job.id), { kind: 'Website', target: String(job.config?.url ?? ''), runId: job.id, when: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
      brand: row.report_brand ?? undefined, verdict: row.verdict, diffs, extra: [['pages', r.pagesVisited.length], ['muted', r.findings.length - live.length]] },
      webTests({ ...r, findings: live }), live.map(f => ({ severity: f.severity, type: f.type, message: f.message })));
    for (const f of files) { const st = await stat(f).catch(() => null); if (!st) continue; const name = f.split('/').pop()!;
      await this.db.query(`INSERT INTO run_files (run_id, org_id, name, size, content_type) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (run_id, name) DO UPDATE SET size = EXCLUDED.size`, [job.id, job.org_id, name, st.size, contentTypeFor(name)]); }
  }
  private async finishRow(job: { id: string; org_id: string; attempts: number }, result: RunResult | undefined, aborted: string | undefined, error: string | undefined) {
    const status = aborted === 'cancelled' ? 'cancelled' : result && !error ? (result.status === 'passed' || result.status === 'failed' ? result.status : 'error') : 'error';
    const files = await scanRunFiles(join(this.o.outRoot, job.id));
    const summary = result ? { perf: result.perf?.slice(0, 300), pagesVisited: result.pagesVisited.slice(0, 500), steps: result.steps.slice(0, 500), auth: result.auth, requestCount: result.requests.length, visualShots: result.visualShots?.slice(0, 150), ...(result.journey ? { journey: result.journey.slice(0, 60) } : {}),
      ...(result.engineRuns ? { engineRuns: Object.fromEntries(Object.entries(result.engineRuns).map(([e, x]) => [e, { pagesVisited: x.pagesVisited.slice(0, 500), findings: x.findings.slice(0, 300), ...(x.error ? { error: String(x.error).slice(0, 300) } : {}), ...(x.skipped ? { skipped: true } : {}) }])) } : {}) } : null;
    await withTx(this.db, async tx => {
      // Fencing: only the worker holding this attempt may write the outcome.
      const ok = (await tx.query(`SELECT 1 FROM runs WHERE id = $1 AND attempts = $2 AND status = 'running' FOR UPDATE`, [job.id, job.attempts])).rows[0];
      if (!ok) return;
      if (result && status !== 'cancelled') {
        for (const f of result.findings.slice(0, MAX_FINDINGS))
          await tx.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message, details, muted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [job.id, job.org_id, ['critical', 'major', 'minor', 'info'].includes(f.severity) ? f.severity : 'info', String(f.type).slice(0, 50), f.url ? String(f.url).slice(0, 2000) : null, String(f.message).slice(0, 4000), evidenceJson(f.evidence), (f as any).mutedBy ?? null]);
      }
      for (const f of files) await tx.query(`INSERT INTO run_files (run_id, org_id, name, size, content_type) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [job.id, job.org_id, f.name, f.size, contentTypeFor(f.name)]);
      await tx.query(`UPDATE runs SET status = $3, summary = $4, error = $5, finished_at = $6, secrets_enc = NULL, cancel_requested = false WHERE id = $1 AND attempts = $2`,
        [job.id, job.attempts, status, summary, status === 'cancelled' ? 'Cancelled' : error ?? result?.error ?? null, this.now()]);
    });
  }

  /** Loop until stop(): claims runs, sleeping briefly when the queue is empty. */
  async loop(idleMs = 1000) {
    while (!this.stopping) {
      let worked = false;
      try { worked = await this.runOnce(); } catch (e: any) { console.error(`[testpilot] worker ${this.id}: ${e?.message ?? e}`); }
      if (!worked && !this.stopping) await new Promise(r => setTimeout(r, idleMs));
    }
  }
  /** Stops claiming new runs and waits for the current one. */
  /**
   * Phase 1 graceful shutdown: claim nothing new; a running run gets graceMs to finish, then it is cancelled
   * (status 'cancelled', never re-queued: an active test must not run twice). Bounded: returns within graceMs + 15 s.
   */
  async stop(graceMs = Number(process.env.TP_SHUTDOWN_GRACE_SEC ?? 60) * 1000) {
    this.stopping = true;
    const cur = this.current; if (!cur) return;
    const done = await Promise.race([cur.then(() => true, () => true), new Promise<boolean>(r => setTimeout(() => r(false), Math.max(0, graceMs)).unref())]);
    if (done) return;
    this.ac?.abort(new Error('cancelled'));
    await Promise.race([cur.catch(() => {}), new Promise(r => setTimeout(r, 15_000).unref())]);
  }
}

/** Marks runs whose worker stopped sending heartbeats as failed (never retried). Returns how many. */
export async function reapStaleRuns(db: Db, opts: { staleMs?: number; now?: () => Date } = {}) {
  const now = opts.now?.() ?? new Date();
  const r = await db.query(`UPDATE runs SET status = 'error', error = 'The test worker stopped during this run (crash or restart). Start the run again.', finished_at = $1, secrets_enc = NULL
    WHERE status = 'running' AND heartbeat_at < $2 RETURNING id`, [now, new Date(now.getTime() - (opts.staleMs ?? 120_000))]);
  return r.rowCount ?? 0;
}

/** Evidence for the findings table: JSON, at most 64 KB (bigger evidence is replaced by a note). */
function evidenceJson(e: unknown): string | null {
  if (e === undefined || e === null) return null;
  try { const s = JSON.stringify(e); return s.length <= 64 * 1024 ? s : JSON.stringify({ note: 'evidence too large to store' }); } catch { return null; }
}

export { newRun };
