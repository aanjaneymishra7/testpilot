import Fastify from 'fastify';
import { z } from 'zod';
import { executeRun, newRun } from '../engine/run.js';
import type { RunResult } from '../engine/types.js';
import { resolveServerAuth, tenantForKey, AuthLimiter } from './auth.js';
import { assertUrlAllowed, UrlBlockedError } from '../net/guard.js';
import { redactRun, redactUrl } from '../engine/redact.js';
import { runInContainer, checkContainerSetup, defaultContainerOptions } from '../runner/docker.js';
import { rm, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseTenantSites, siteApproved, ACTIVE_FEATURES } from './sites.js';

// Last-resort safety net: one bad request must never take down every run in this process.
process.on('unhandledRejection', e => console.error('[testpilot] unhandled rejection (contained):', (e as any)?.message ?? e));
process.on('uncaughtException', e => console.error('[testpilot] uncaught exception (contained):', e?.message ?? e));


// Each run in its own isolated container (production default). In-process only for local development.
const RUNNER = process.env.TP_RUNNER ?? 'docker';
if (RUNNER === 'docker') {
  const problem = await checkContainerSetup();
  if (problem) { console.error(`Refusing to start: ${problem}. For local development only: TP_RUNNER=inprocess`); process.exit(1); }
} else if (RUNNER !== 'inprocess') { console.error('TP_RUNNER must be docker or inprocess'); process.exit(1); }
else console.warn('WARNING: TP_RUNNER=inprocess: runs are NOT isolated in containers. Local development only.');

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_TARGETS === '1';

let auth: ReturnType<typeof resolveServerAuth>;
let approvedSites: ReturnType<typeof parseTenantSites>;
try {
  auth = resolveServerAuth(process.env, process.argv);
  // Which tenant may run ACTIVE tests (writes, fuzzing, form probes, OTP replays, insecure TLS) on which sites. See SCOPE.md.
  approvedSites = parseTenantSites(process.env.TESTPILOT_TENANT_SITES ?? '', new Set(auth.tenants.keys()));
} catch (e: any) { console.error(e.message); process.exit(1); }

// Where run files live (screenshots, report, generated tests), in BOTH runner modes, and how long they are kept.
const OUT_ROOT = defaultContainerOptions().outRoot;
const RETENTION_MS = Number(process.env.TP_RETENTION_HOURS ?? 168) * 3_600_000;
if (!(RETENTION_MS > 0)) { console.error('TP_RETENTION_HOURS must be a positive number'); process.exit(1); }
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Removes a run's files from disk. Only ever a UUID folder directly inside OUT_ROOT. */
async function deleteRunFiles(id: string) {
  if (!RUN_ID.test(id)) return;
  await rm(join(OUT_ROOT, id), { recursive: true, force: true }).catch(e => console.error(`[testpilot] could not delete files of run ${id}: ${e.code ?? e.message}`));
}
/** Forgets a run everywhere: memory AND disk. */
function dropRun(id: string) { runs.delete(id); owner.delete(id); void deleteRunFiles(id); }

// MVP: in-memory store + concurrency-limited queue. Next step: Postgres + BullMQ workers, orgs, plans, metering.
const runs = new Map<string, RunResult>();
const owner = new Map<string, string>(); // run id -> tenant
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL ?? 2);
const MAX_QUEUE = Number(process.env.MAX_QUEUE ?? 20);              // waiting runs; beyond this -> 429
const MAX_STORED_RUNS = Number(process.env.MAX_STORED_RUNS ?? 200); // finished runs kept in memory; oldest evicted
const limiter = new AuthLimiter();
const MAX_QUEUED_PER_TENANT = Number(process.env.MAX_QUEUED_PER_TENANT ?? 5);   // one tenant can't fill the queue for everyone
const MAX_STORED_PER_TENANT = Number(process.env.MAX_STORED_PER_TENANT ?? 100); // nor evict other tenants' results
const countFor = (tenant: string, pred: (r: RunResult) => boolean) => [...runs.values()].filter(r => owner.get(r.id) === tenant && pred(r)).length;
/** Keeps memory bounded: drop the oldest FINISHED runs beyond the cap. */
function evictOldRuns(tenant: string) {
  // First this tenant's own oldest finished runs (per-tenant cap), then globally oldest only if still over the global cap.
  const done = (r: RunResult) => r.status !== 'queued' && r.status !== 'running';
  for (const [id, r] of runs) { if (countFor(tenant, () => true) <= MAX_STORED_PER_TENANT) break; if (owner.get(id) === tenant && done(r)) dropRun(id); }
  // Global cap: evict from whichever tenant stores the MOST runs (never a smaller tenant to make room for a bigger one).
  while (runs.size > MAX_STORED_RUNS) {
    const per = new Map<string, number>(); for (const id of runs.keys()) per.set(owner.get(id)!, (per.get(owner.get(id)!) ?? 0) + 1);
    const biggest = [...per.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const victim = [...runs].find(([id, r]) => owner.get(id) === biggest && done(r));
    if (!victim) break;
    dropRun(victim[0]);
  }
}
let active = 0;
const pending: Array<() => Promise<void>> = [];
const pump = () => {
  while (active < MAX_PARALLEL && pending.length) {
    active++;
    pending.shift()!().finally(() => { active--; pump(); });
  }
};

const RunBody = z.object({
  url: z.string().url(),
  maxPages: z.number().int().min(1).max(100).default(10),
  apiFuzz: z.boolean().default(false),
  formValidation: z.boolean().default(false),
  otpSecurity: z.boolean().default(true),
  aggressive: z.boolean().default(false),
  insecureTls: z.boolean().default(false),
  auth: z.object({
    loginUrl: z.string().url(),
    otp: z.enum(['email', 'sms', 'totp', 'none']).default('none'),
    identifier: z.string().optional(),
    password: z.string().optional(),
    totpSecret: z.string().optional(),
  }).optional(),
});

// Logs never contain headers (API key, cookies) and URLs are redacted (a key mistakenly sent as ?x-api-key=... stays out of logs).
// Behind a load balancer every client would otherwise share the LB's address (one bad client locks out everyone).
// TP_TRUST_PROXY = number of proxy hops, or comma-separated proxy IPs/CIDRs. Unset = trust nothing (X-Forwarded-For ignored).
const trustProxyEnv = process.env.TP_TRUST_PROXY?.trim();
const hops = trustProxyEnv && /^\d+$/.test(trustProxyEnv) ? Number(trustProxyEnv) : null;
const trustProxy = !trustProxyEnv ? false : hops !== null ? (_addr: string, hop: number) => hop < hops : trustProxyEnv.split(',').map(x => x.trim()).filter(Boolean);
if (trustProxyEnv === 'true') { console.error('TP_TRUST_PROXY=true would trust any client-supplied X-Forwarded-For; give the hop count or proxy addresses'); process.exit(1); }
const app = Fastify({
  trustProxy,
  logger: { serializers: { req: (r: any) => ({ method: r.method, url: redactUrl('http://x' + r.url).replace(/^http:\/\/x/, ''), remoteAddress: r.ip ?? r.socket?.remoteAddress }) } },
  bodyLimit: 64 * 1024,
});

app.addHook('onRequest', async (req, reply) => {
  if (!auth.key) { (req as any).tenant = 'local'; return; }
  // A valid key always works, even from an address that is blocked for failed attempts: a shared IP (office NAT,
  // load balancer) must not let one client lock out real tenants. Keys are 256-bit random, so this gives guessers nothing.
  const tenant = tenantForKey(req.headers['x-api-key'], auth.tenants);
  if (tenant) { (req as any).tenant = tenant; return; }
  if (limiter.isBlocked(req.ip)) return reply.code(429).header('retry-after', '900').send({ error: 'too_many_failed_attempts' });
  const tooMany = limiter.fail(req.ip);
  return tooMany ? reply.code(429).header('retry-after', '60').send({ error: 'too_many_failed_attempts' }) : reply.code(401).send({ error: 'unauthorized' });
});

app.post('/v1/runs', async (req, reply) => {
  const body = RunBody.safeParse(req.body);
  if (!body.success) return reply.code(400).send(body.error.flatten());
  // Approval first: it needs no DNS, so unapproved active requests are refused without resolving anything.
  const tenant = (req as any).tenant as string;
  const targets = [body.data.url, body.data.auth?.loginUrl].filter((x): x is string => !!x);
  const approved = tenant === 'local' || targets.every(t => siteApproved(approvedSites, tenant, t)); // 'local' = --insecure-local developer
  const requestedActive = ACTIVE_FEATURES.filter(f => body.data[f] === true);
  if (!approved && requestedActive.length) {
    return reply.code(403).send({ error: 'site_not_approved', message: `${requestedActive.join(', ')} can only run on sites approved for your account. Read-only testing of this site is allowed.` });
  }
  try {
    await assertUrlAllowed(body.data.url, { allowPrivate: ALLOW_PRIVATE });
    if (body.data.auth) await assertUrlAllowed(body.data.auth.loginUrl, { allowPrivate: ALLOW_PRIVATE });
  } catch (e) {
    if (e instanceof UrlBlockedError) return reply.code(400).send({ error: 'url_not_allowed', message: e.message });
    throw e;
  }
  const skipped = !approved && body.data.otpSecurity ? ['otpSecurity'] : []; // OTP replay/brute-force checks are active tests too
  if (countFor(tenant, r => r.status === 'queued' || r.status === 'running') >= MAX_QUEUED_PER_TENANT) return reply.code(429).header('retry-after', '60').send({ error: 'tenant_quota', message: `You already have ${MAX_QUEUED_PER_TENANT} runs waiting or running` });
  if (pending.length >= MAX_QUEUE) return reply.code(429).header('retry-after', '60').send({ error: 'queue_full', message: `${pending.length} runs already waiting` });
  const run = newRun();
  runs.set(run.id, run);
  owner.set(run.id, tenant);
  evictOldRuns(tenant);
  const cfg = { ...body.data, otpSecurity: approved && body.data.otpSecurity, allowPrivate: ALLOW_PRIVATE, knowledgeDir: '/nonexistent', outputDir: OUT_ROOT }; // never the server's shared ./knowledge (tenant leak)
  pending.push(async () => { RUNNER === 'docker' ? await runInContainer(cfg, run).catch(e => { run.status = 'error'; run.error = String(e.message ?? e); }) : await executeRun(cfg, run).catch(e => { if (run.status === 'queued' || run.status === 'running') { run.status = 'error'; run.error = String(e?.message ?? e); run.finishedAt = new Date().toISOString(); } }); });
  pump();
  return reply.code(202).send({ id: run.id, status: run.status, ...(skipped.length ? { skipped, skippedReason: 'site not approved for active tests' } : {}) });
});

app.get('/v1/runs/:id', async (req, reply) => {
  const id = (req.params as any).id;
  const run = runs.get(id);
  if (!run || owner.get(id) !== (req as any).tenant) return reply.code(404).send({ error: 'not found' }); // other tenants' runs don't exist for you
  const { requests, ...summary } = redactRun(run); // safe even while the run is still in progress
  return { ...summary, requestCount: requests.length };
});

app.get('/v1/runs', async req => [...runs.values()].filter(r => owner.get(r.id) === (req as any).tenant).map(r => ({ id: r.id, status: r.status, startedAt: r.startedAt, findings: r.findings.length })));

app.delete('/v1/runs/:id', async (req, reply) => {
  const id = (req.params as any).id;
  const run = runs.get(id);
  if (!run || owner.get(id) !== (req as any).tenant) return reply.code(404).send({ error: 'not found' });
  if (run.status === 'queued' || run.status === 'running') return reply.code(409).send({ error: 'run_in_progress', message: 'Wait for the run to finish, then delete it' });
  runs.delete(id); owner.delete(id); await deleteRunFiles(id);
  return reply.code(204).send();
});

/** Retention: finished runs older than TP_RETENTION_HOURS are removed from memory and disk; so are run folders left on
 * disk by an earlier server process (they are no longer in memory, so nothing else would ever delete them). */
async function sweep() {
  const cutoff = Date.now() - RETENTION_MS;
  for (const [id, r] of runs) {
    if (r.status === 'queued' || r.status === 'running') continue;
    if (Date.parse(r.finishedAt ?? r.startedAt) < cutoff) dropRun(id);
  }
  let names: string[] = [];
  try { names = await readdir(OUT_ROOT); } catch { return; }
  for (const n of names) {
    if (!RUN_ID.test(n) || runs.has(n)) continue;
    const st = await stat(join(OUT_ROOT, n)).catch(() => null);
    if (st && st.mtimeMs < cutoff) await deleteRunFiles(n);
  }
}
const SWEEP_MS = Math.min(3_600_000, Math.max(1000, RETENTION_MS / 4));
void sweep().catch(() => {});
setInterval(() => { void sweep().catch(e => console.error('[testpilot] retention sweep failed:', e?.message ?? e)); }, SWEEP_MS).unref();

app.listen({ port: Number(process.env.PORT ?? 4000), host: auth.host }).then(() => {
  if (auth.insecureLocal) console.warn('WARNING: --insecure-local: no API key, listening on 127.0.0.1 only');
});
