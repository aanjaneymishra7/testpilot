/**
 * Runs: submit, list, read, cancel, delete, files. Every query is scoped by org id.
 *  - Submit validates input, applies the SSRF guard, requires a VERIFIED domain for active features (403 otherwise),
 *    skips OTP security replays on unverified sites, enforces a per-org quota, and stores test credentials encrypted.
 *  - Files are only served if listed in run_files for that run AND org, opened without following symlinks, and only
 *    from inside that run's own folder (a compromised worker container can't plant a link to host files).
 */
import { z } from 'zod';
import { open, rm, realpath, lstat, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, sep, extname } from 'node:path';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { checkRunSize, orgPlan } from '../orgs/plans.js';
import { assertEngineAllowed } from '../engine/engines.js';
import { vetPlan } from '../ai/plan.js';
import { UUID, OrgError } from '../orgs/service.js';
import type { Domains } from '../domains/service.js';
import { assertUrlAllowed, UrlBlockedError } from '../net/guard.js';
import type { SecretBox } from '../platform/secrets.js';
import { storageFor } from '../storage/storage.js';

export const RunBody = z.object({
  url: z.string().url().max(2000),
  maxPages: z.number().int().min(1).max(100).default(10),
  apiFuzz: z.boolean().default(false),
  formValidation: z.boolean().default(false),
  /** Phase 10: safe-mode form checks (passive: needs no verified domain) */
  formChecks: z.boolean().default(false),
  /** Phase 11: quality checks (passive, no verified domain needed) */
  learnApi: z.boolean().default(false),
  prScreenshots: z.boolean().default(false),
  /** Phase 14: run on the org's self-hosted runner (inside their network) instead of TestPilot's workers */
  selfHosted: z.boolean().default(false),
  /** Phase 14: test from another country (TP_REGION_PROXIES) */
  region: z.string().regex(/^[a-z]{2,12}$/).optional(),
  /** Phase 14: saved session cookies for the site (encrypted like passwords) */
  sessionCookies: z.array(z.object({ name: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/), value: z.string().max(4096).regex(/^[^\s;,\u0000-\u001f"]*$/), path: z.string().regex(/^\/[^\s;]{0,200}$/).optional() }).strict()).max(30).optional(),
  performance: z.boolean().default(false), seo: z.boolean().default(false), contentChecks: z.boolean().default(false), securityChecks: z.boolean().default(false),
  /** Phase 9: plain-language test instructions (executed from step 3) */
  instructions: z.string().trim().min(3).max(4000).optional(),
  /** Phase 9: a reviewed plan; ALWAYS re-validated and re-vetted below (never trusted from the client) */
  plan: z.array(z.unknown()).min(1).max(50).optional(),
  /** Phase 10: named tests; each plan is re-vetted below like `plan` */
  tests: z.array(z.object({ name: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f]*$/), plan: z.array(z.unknown()).min(1).max(50) }).strict()).max(20).optional(),
  a11y: z.object({ level: z.enum(['A', 'AA']).optional(), ignoreRules: z.array(z.string().regex(/^[a-z0-9-]{2,50}$/)).max(50).optional(), ignoreSelectors: z.array(z.string().max(200).regex(/^[^{};]*$/)).max(30).optional(), keyboard: z.boolean().optional() }).strict().optional(),
  otpSecurity: z.boolean().default(true),
  aggressive: z.boolean().default(false),
  insecureTls: z.boolean().default(false),
  untrusted: z.boolean().optional(),
  visual: z.object({ viewports: z.array(z.object({ name: z.string(), width: z.number().int(), height: z.number().int() })).max(4).optional(), masks: z.array(z.string().max(200)).max(30).optional(),
    engines: z.array(z.enum(['chromium', 'firefox', 'webkit'])).max(3).optional(),
    devices: z.array(z.object({ id: z.string().max(40), orientations: z.array(z.enum(['portrait', 'landscape'])).max(2).optional() }).strict()).max(6).optional() }).optional(),
  auth: z.object({
    loginUrl: z.string().url().max(2000),
    otp: z.enum(['email', 'totp', 'none']).default('none'),
    identifier: z.string().max(254).optional(),
    password: z.string().max(200).optional(),
    totpSecret: z.string().max(200).optional(),
    successUrlPattern: z.string().max(500).optional(),
  }).strict().optional(),
}).strict();
export type RunInput = z.infer<typeof RunBody>;
const IdentityBody = z.object({
  name: z.string().regex(/^[A-Za-z0-9 _-]{1,40}$/),
  kind: z.enum(['bearer', 'header', 'basic', 'cookie', 'none', 'login', 'oauth2']),
  value: z.string().max(4000).refine(v => !/[\r\n]/.test(v), 'no line breaks').optional(),
  header: z.string().regex(/^[A-Za-z0-9-]{1,100}$/).optional(),
}).strict();
export const ApiRunBody = z.object({
  kind: z.literal('api'),
  url: z.string().url().max(2000),
  specId: z.string().uuid(),
  identities: z.array(IdentityBody).max(5).default([]),
  aggressive: z.boolean().default(false),
  allowDelete: z.boolean().default(false),
  rateLimitProbe: z.boolean().default(false),
  maxRequests: z.number().int().min(1).max(2000).default(2000),
}).strict();
export const ACTIVE = ['aggressive', 'apiFuzz', 'formValidation', 'insecureTls', 'allowDelete', 'rateLimitProbe'] as const;
const MAX_ACTIVE_PER_ORG = 10;
/** Phase 1: total waiting runs across ALL orgs (backpressure). One global lock makes the count exact under concurrency. */
/** Phase 14: TP_REGION_PROXIES = {"in": "http://user:pass@proxy-in:3128", "us": "..."} (operator setting, validated). */
export function regionProxies(env: Record<string, string | undefined> = process.env): Record<string, string> {
  if (!env.TP_REGION_PROXIES) return {};
  let o: any; try { o = JSON.parse(env.TP_REGION_PROXIES); } catch { throw new Error('TP_REGION_PROXIES must be JSON: {"in": "http://host:port"}'); }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o ?? {})) { if (!/^[a-z]{2,12}$/.test(k) || typeof v !== 'string' || !/^http:\/\/[^\s/]+:\d{2,5}\/?$/.test(v)) throw new Error(`TP_REGION_PROXIES: bad entry "${k}"`); out[k] = v; }
  return out;
}
export const MAX_QUEUED_TOTAL = (() => { const n = Number(process.env.TP_MAX_QUEUED_TOTAL ?? 500); if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new Error('TP_MAX_QUEUED_TOTAL must be a whole number from 1 to 1000000'); return n; })();
/** Round 28: one person can't fill the global queue by creating many orgs: runs they started (directly, or with an API key
 * they created) across ALL orgs are capped. Runs under the global queue lock, so the count is exact. */
export const MAX_ACTIVE_PER_USER = (() => { const n = Number(process.env.TP_MAX_ACTIVE_PER_USER ?? 20); if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new Error('TP_MAX_ACTIVE_PER_USER must be a whole number from 1 to 100000'); return n; })();
async function checkUserCap(tx: import('../db/db.js').Tx, actor: { userId?: string; keyId?: string }, max: number) {
  const user = actor.userId ?? (actor.keyId ? (await tx.query(`SELECT created_by FROM api_keys WHERE id = $1`, [actor.keyId])).rows[0]?.created_by : undefined);
  if (!user) return;   // a key whose creator was deleted: only the org and global caps apply
  const n = (await tx.query(`SELECT count(*)::int n FROM runs r LEFT JOIN api_keys k ON k.id = r.created_by_key
    WHERE r.status IN ('queued', 'running') AND (r.created_by_user = $1 OR k.created_by = $1)`, [user])).rows[0].n;
  if (n >= max) throw new OrgError('too_many_runs', 429, `At most ${max} runs waiting or running per person, across all organisations.`);
}
async function checkQueueCap(tx: import('../db/db.js').Tx, max = MAX_QUEUED_TOTAL) {
  await tx.query(`SELECT pg_advisory_xact_lock(815200003)`);
  const n = (await tx.query(`SELECT count(*)::int n FROM runs WHERE status = 'queued'`)).rows[0].n;
  if (n >= max) throw new OrgError('queue_full', 429, `TestPilot is busy: ${n} runs are waiting. Try again in a minute.`);
}

export interface RunsOptions { allowPrivateTargets?: boolean; outRoot: string; now?: () => Date; guard?: import('../net/guard.js').GuardOptions; maxQueuedTotal?: number; maxActivePerUser?: number; }
export interface Actor { userId?: string; keyId?: string; }

const CT: Record<string, string> = { '.md': 'text/markdown; charset=utf-8', '.json': 'application/json', '.ts': 'text/plain; charset=utf-8', '.png': 'image/png', '.webm': 'video/webm', '.txt': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8', '.pdf': 'application/pdf' };
export const contentTypeFor = (name: string) => CT[extname(name).toLowerCase()] ?? 'application/octet-stream';
export const FILE_NAME = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export class Runs {
  constructor(private db: Db, private domains: Domains, private box: SecretBox, private o: RunsOptions) {}
  private now() { return this.o.now?.() ?? new Date(); }

  async create(orgId: string, actor: Actor, body: unknown, opts: { projectId?: string } = {}) {
    if (body && typeof body === 'object' && (body as any).kind === 'api') return this.createApi(orgId, actor, body);
    const p = RunBody.safeParse(body);
    if (!p.success) throw new OrgError('bad_request', 400, p.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ').slice(0, 500));
    const b = p.data;
    for (const e of b.visual?.engines ?? []) { try { assertEngineAllowed(e); } catch (err: any) { throw new OrgError('engine_unavailable', 400, err.message); } }
    checkRunSize(await orgPlan(this.db, orgId), b.visual, b.maxPages);
    if (b.plan) { try { (b as any).plan = vetPlan(b.plan, b.url).steps; } catch (e: any) { throw new OrgError('bad_request', 400, 'plan: ' + (e?.issues?.slice?.(0, 3).map((i: any) => `step ${Number(i.path?.[0]) + 1}: ${i.message}`).join('; ') ?? 'invalid')); } }   // plan + per-run screenshot cap, before anything starts
    for (const [i, t] of (b.tests ?? []).entries()) { try { (t as any).plan = vetPlan(t.plan, b.url).steps; } catch (e: any) { throw new OrgError('bad_request', 400, `tests[${i}]: ` + (e?.issues?.slice?.(0, 3).map((x: any) => `step ${Number(x.path?.[0]) + 1}: ${x.message}`).join('; ') ?? 'invalid')); } }
    if (b.auth?.otp === 'totp' && !b.auth.totpSecret) throw new OrgError('bad_request', 400, 'auth.otp=totp needs auth.totpSecret');
    if (b.auth?.successUrlPattern) { try { new RegExp(b.auth.successUrlPattern); } catch { throw new OrgError('bad_request', 400, 'auth.successUrlPattern is not a valid regular expression'); } }
    const targets = [b.url, b.auth?.loginUrl].filter((x): x is string => !!x);
    // Active testing only on verified domains (no DNS needed to refuse: checked first).
    const requested = ACTIVE.filter(f => (b as any)[f]);
    let approved = true;
    for (const t of targets) if (!(await this.domains.approvedForActive(orgId, t))) approved = false;
    if (requested.length && !approved) throw new OrgError('domain_not_verified', 403, `${requested.join(', ')} need a verified domain. Verify the site under Domains first. Read-only testing works without it.`);
    if (b.region && !Object.hasOwn(regionProxies(), b.region)) throw new OrgError('bad_request', 400, `Unknown region "${b.region}". Available: ${Object.keys(regionProxies()).join(', ') || 'none (TP_REGION_PROXIES is not set)'}.`);
    if (b.selfHosted && !(await this.db.query(`SELECT 1 FROM runners WHERE org_id = $1 LIMIT 1`, [orgId])).rows[0]) throw new OrgError('no_runner', 400, 'Add a self-hosted runner first (Members → Runners).');
    // self-hosted runs may target private addresses: only the customer's own runner (inside their network) opens them
    if (!b.selfHosted) try { for (const t of targets) await assertUrlAllowed(t, { ...this.o.guard, allowPrivate: !!this.o.allowPrivateTargets }); }
    catch (e) { if (e instanceof UrlBlockedError) throw new OrgError('url_not_allowed', 400, e.message); throw e; }
    const skipped = !approved && b.otpSecurity && b.auth ? ['otpSecurity'] : [];
    const { password, totpSecret, ...authRest } = b.auth ?? ({} as any);
    const { sessionCookies, ...bRest } = b as any;
    const config = { ...bRest, otpSecurity: approved && b.otpSecurity, auth: b.auth ? authRest : undefined, ...(sessionCookies?.length ? { session: true } : {}) };
    return withTx(this.db, async tx => {
      if ((await tx.query(`SELECT suspended_at FROM orgs WHERE id = $1 FOR UPDATE`, [orgId])).rows[0]?.suspended_at) throw new OrgError('org_suspended', 403, 'This organisation is suspended. Contact TestPilot support.');
      const active = (await tx.query(`SELECT count(*)::int n FROM runs WHERE org_id = $1 AND status IN ('queued', 'running')`, [orgId])).rows[0].n;
      if (active >= MAX_ACTIVE_PER_ORG) throw new OrgError('too_many_runs', 429, `At most ${MAX_ACTIVE_PER_ORG} runs waiting or running per organisation`);
      await checkQueueCap(tx, this.o.maxQueuedTotal ?? MAX_QUEUED_TOTAL);
      await checkUserCap(tx, actor, this.o.maxActivePerUser ?? MAX_ACTIVE_PER_USER);
      const id = (await tx.query(`SELECT gen_random_uuid() id`)).rows[0].id as string;
      const secrets = password || totpSecret || sessionCookies?.length ? this.box.seal(id, { password, totpSecret, ...(sessionCookies?.length ? { sessionCookies } : {}) }) : null;
      await tx.query(`INSERT INTO runs (id, org_id, created_by_user, created_by_key, target_url, config, secrets_enc, skipped, created_at, project_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, orgId, actor.userId ?? null, actor.keyId ?? null, b.url, config, secrets, skipped.length ? JSON.stringify(skipped) : null, this.now(), opts.projectId ?? null]);
      return { id, status: 'queued', ...(skipped.length ? { skipped, skippedReason: 'domain not verified' } : {}) };
    });
  }

  /** API run: spec must belong to this org; active options need aggressive + a verified domain; credentials encrypted. */
  private async createApi(orgId: string, actor: Actor, body: unknown) {
    const p = ApiRunBody.safeParse(body);
    if (!p.success) throw new OrgError('bad_request', 400, p.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ').slice(0, 500));
    const b = p.data;
    if ((b.allowDelete || b.rateLimitProbe) && !b.aggressive) throw new OrgError('bad_request', 400, 'allowDelete and rateLimitProbe need aggressive mode');
    if (new Set(b.identities.map(i => i.name)).size !== b.identities.length) throw new OrgError('bad_request', 400, 'identity names must be unique');
    if (b.identities.some(i => i.kind === 'header' && !i.header)) throw new OrgError('bad_request', 400, 'identities of kind "header" need a header name');
    if (!UUID.test(b.specId) || !(await this.db.query(`SELECT 1 FROM api_specs WHERE id = $1 AND org_id = $2`, [b.specId, orgId])).rows[0]) throw new OrgError('not_found', 404, 'API spec not found');
    const requested = ACTIVE.filter(f => (b as any)[f]);
    if (requested.length && !(await this.domains.approvedForActive(orgId, b.url))) throw new OrgError('domain_not_verified', 403, `${requested.join(', ')} need a verified domain. Verify the API's domain under Domains first. Read-only API testing works without it.`);
    try { await assertUrlAllowed(b.url, { ...this.o.guard, allowPrivate: !!this.o.allowPrivateTargets }); }
    catch (e) { if (e instanceof UrlBlockedError) throw new OrgError('url_not_allowed', 400, e.message); throw e; }
    const config = { ...b, identities: b.identities.map(({ value, ...rest }) => rest) };   // no secrets in config
    const values = Object.fromEntries(b.identities.filter(i => i.value).map(i => [i.name, i.value!]));
    return withTx(this.db, async tx => {
      if ((await tx.query(`SELECT suspended_at FROM orgs WHERE id = $1 FOR UPDATE`, [orgId])).rows[0]?.suspended_at) throw new OrgError('org_suspended', 403, 'This organisation is suspended. Contact TestPilot support.');
      const active = (await tx.query(`SELECT count(*)::int n FROM runs WHERE org_id = $1 AND status IN ('queued', 'running')`, [orgId])).rows[0].n;
      if (active >= MAX_ACTIVE_PER_ORG) throw new OrgError('too_many_runs', 429, `At most ${MAX_ACTIVE_PER_ORG} runs waiting or running per organisation`);
      await checkQueueCap(tx, this.o.maxQueuedTotal ?? MAX_QUEUED_TOTAL);
      await checkUserCap(tx, actor, this.o.maxActivePerUser ?? MAX_ACTIVE_PER_USER);
      const id = (await tx.query(`SELECT gen_random_uuid() id`)).rows[0].id as string;
      const secrets = Object.keys(values).length ? this.box.seal(id, { identities: values }) : null;
      await tx.query(`INSERT INTO runs (id, org_id, kind, api_spec_id, created_by_user, created_by_key, target_url, config, secrets_enc, created_at) VALUES ($1,$2,'api',$3,$4,$5,$6,$7,$8,$9)`,
        [id, orgId, b.specId, actor.userId ?? null, actor.keyId ?? null, b.url, config, secrets, this.now()]);
      return { id, status: 'queued' };
    });
  }

  async list(orgId: string, opts: { limit?: unknown; before?: unknown } = {}) {
    const limit = Math.min(100, Math.max(1, Number(opts.limit) || 50));
    const before = typeof opts.before === 'string' && !isNaN(Date.parse(opts.before)) ? new Date(opts.before) : null;
    return (await this.db.query(`SELECT r.id, r.kind, r.status, r.target_url, r.created_at, r.started_at, r.finished_at,
        (SELECT count(*)::int FROM findings f WHERE f.run_id = r.id AND f.org_id = r.org_id) AS findings
      FROM runs r WHERE r.org_id = $1 AND ($2::timestamptz IS NULL OR r.created_at < $2) ORDER BY r.created_at DESC LIMIT $3`, [orgId, before, limit])).rows;
  }

  async get(orgId: string, id: string) {
    if (!UUID.test(id)) return null;
    const r = (await this.db.query(`SELECT id, kind, status, verdict, project_id, target_url, config, summary, error, skipped, created_at, started_at, finished_at, cancel_requested FROM runs WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0];
    if (!r) return null;
    const findings = (await this.db.query(`SELECT f.severity, f.type, f.url, f.message, f.details,
      CASE WHEN f.muted_retro AND m.expires_at IS NOT NULL AND m.expires_at <= now() THEN NULL ELSE f.muted_by END AS muted_by
      FROM findings f LEFT JOIN mute_rules m ON m.id = f.muted_by WHERE f.run_id = $1 AND f.org_id = $2 ORDER BY f.id`, [id, orgId])).rows;
    const files = (await this.db.query(`SELECT name, size, content_type FROM run_files WHERE run_id = $1 AND org_id = $2 ORDER BY name`, [id, orgId])).rows;
    // SCOPE-20: did this run create its project's baseline? (the run page words a first run differently)
    const baseline_seeded = !!r.project_id && !!(await this.db.query(`SELECT 1 FROM baseline_history WHERE run_id = $1 AND org_id = $2 AND action = 'seeded' LIMIT 1`, [id, orgId])).rows[0];
    return { ...r, baseline_seeded, findings, files };
  }

  /** Queued -> cancelled now. Running -> the worker stops it at its next heartbeat. */
  async cancel(orgId: string, id: string) {
    if (!UUID.test(id)) return null;
    return withTx(this.db, async tx => {
      const r = (await tx.query(`SELECT status FROM runs WHERE id = $1 AND org_id = $2 FOR UPDATE`, [id, orgId])).rows[0];
      if (!r) return null;
      if (r.status === 'queued') { await tx.query(`UPDATE runs SET status = 'cancelled', finished_at = $3, secrets_enc = NULL WHERE id = $1 AND org_id = $2`, [id, orgId, this.now()]); return 'cancelled'; }
      if (r.status === 'running') { await tx.query(`UPDATE runs SET cancel_requested = true WHERE id = $1 AND org_id = $2`, [id, orgId]); return 'cancelling'; }
      return r.status as string;
    });
  }

  /** Removes a finished run: rows (cascade) and files. */
  async delete(orgId: string, id: string): Promise<'deleted' | 'in_progress' | null> {
    if (!UUID.test(id)) return null;
    const r = (await this.db.query(`SELECT status FROM runs WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0];
    if (!r) return null;
    if (r.status === 'queued' || r.status === 'running') return 'in_progress';
    await this.db.query(`DELETE FROM runs WHERE id = $1 AND org_id = $2`, [id, orgId]);
    await storageFor(this.o.outRoot).remove(id);
    return 'deleted';
  }

  /** Opens a run file for download, or null. Never follows symlinks; never leaves the run's folder. */
  async openFile(orgId: string, id: string, name: string) {
    if (!UUID.test(id) || !FILE_NAME.test(name) || name.split('/').some(p => p === '.' || p === '..')) return null;
    const row = (await this.db.query(`SELECT size, content_type FROM run_files WHERE run_id = $1 AND org_id = $2 AND name = $3`, [id, orgId, name])).rows[0];
    if (!row) return null;
    const f = await storageFor(this.o.outRoot).open(`${id}/${name}`);   // never follows symlinks, never leaves the store
    return f ? { ...f, contentType: row.content_type as string } : null;
  }
}

/** Lists regular files in a run folder (no symlinks, safe names only, bounded). */
export async function scanRunFiles(dir: string, max = 500): Promise<Array<{ name: string; size: number }>> {
  const out: Array<{ name: string; size: number }> = [];
  async function walk(rel: string, depth: number) {
    if (depth > 4 || out.length >= max) return;
    let ents: import('node:fs').Dirent[] = [];
    try { ents = await readdir(join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= max) return;
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (!FILE_NAME.test(name)) continue;
      const st = await lstat(join(dir, name)).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) await walk(name, depth + 1);
      else if (st.isFile()) out.push({ name, size: st.size });
    }
  }
  await walk('', 0);
  return out;
}
