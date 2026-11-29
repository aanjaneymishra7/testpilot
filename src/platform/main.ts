/**
 * Production entry point:  npm run platform
 * One program, several roles (run them together or as separate processes / machines):
 *   TP_ROLES=web,worker,scheduler,smtp   (default: web,worker,scheduler)
 * Required: DATABASE_URL, APP_URL (https://...), TP_SECRET_KEY (openssl rand -hex 32)
 * Optional: PORT (4000), HOST (0.0.0.0), TP_MIGRATE=1 (apply migrations at start), TP_OUT_ROOT (./output),
 *           TP_RETENTION_HOURS (168), TP_TRUST_PROXY (hops or proxy IPs), TP_RUNNER (docker|inprocess), TP_WORKERS (2),
 *           INBOX_DOMAIN + SMTP_PORT (25) for hosted email OTP, ALLOW_PRIVATE_TARGETS=1 (self-hosted only),
 *           TP_DEV=1 (allows http APP_URL and printing emails to the log), TP_RECORDER=1 (record tests by clicking: Chrome in the web process; on by default only with TP_DEV=1).
 */
import { resolve } from 'node:path';
import { createDb } from '../db/db.js';
import { collectMetrics, incr } from './metrics.js';
import { AlwaysOn } from '../alwayson/service.js';
import { Runs } from '../runs/service.js';
import { Projects } from '../visual/projects.js';
import { writeProbe, checkSharedStorage, pruneProbes } from '../storage/storage.js';
import { migrate } from '../db/migrate.js';
import { buildPlatform } from './app.js';
import { SecretBox } from './secrets.js';
import { ConsoleMailer, SmtpMailer, parseSmtp, type Mailer } from '../accounts/mailer.js';
import { parseBetaCodes } from '../accounts/service.js';
import { Worker } from '../runs/worker.js';
import { containerExecutor, inProcessExecutor } from '../runs/executors.js';
import { checkContainerSetup } from '../runner/docker.js';
import { Scheduler } from './scheduler.js';
import { Domains } from '../domains/service.js';
import { GitLab } from '../codehost/gitlab.js';
import { axeScript } from '../a11y/audit.js';
import { readAiConfig, AiClient } from '../ai/provider.js';
import { Bitbucket } from '../codehost/bitbucket.js';
import { GitHubApp } from '../github/app.js';
import { createRunInbox, InboxSmtpServer, pruneInbox } from '../inbox/hosted.js';

process.on('unhandledRejection', e => console.error('[testpilot] unhandled rejection (contained):', (e as any)?.message ?? e));
process.on('uncaughtException', e => console.error('[testpilot] uncaught exception (contained):', e?.message ?? e));

export function readConfig(env: NodeJS.ProcessEnv) {
  const fail = (m: string) => { throw new Error(`Refusing to start: ${m}`); };
  const dev = env.TP_DEV === '1';
  const intEnv = (k: string, def: number, min: number, max: number) => { const v = env[k]; if (v === undefined || v === '') return def; const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) fail(`${k} must be a whole number from ${min} to ${max}`); return n; };
  if (env.TP_METRICS_TOKEN !== undefined && env.TP_METRICS_TOKEN.length < 16) fail('TP_METRICS_TOKEN must be at least 16 characters (openssl rand -hex 24)');
  if (env.TP_SHUTDOWN_GRACE_SEC !== undefined && !(Number.isInteger(Number(env.TP_SHUTDOWN_GRACE_SEC)) && Number(env.TP_SHUTDOWN_GRACE_SEC) >= 0 && Number(env.TP_SHUTDOWN_GRACE_SEC) <= 3600)) fail('TP_SHUTDOWN_GRACE_SEC must be a whole number of seconds from 0 to 3600');
  const roles = new Set((env.TP_ROLES ?? 'web,worker,scheduler').split(',').map(s => s.trim()).filter(Boolean));
  for (const r of roles) if (!['web', 'worker', 'scheduler', 'smtp'].includes(r)) fail(`unknown role "${r}" in TP_ROLES`);
  if (!env.DATABASE_URL) fail('DATABASE_URL is not set');
  const appUrl = env.APP_URL ?? fail('APP_URL is not set (e.g. https://app.example.com)');
  let u: URL; try { u = new URL(appUrl); } catch { return fail('APP_URL is not a valid URL'); }
  if (u.protocol !== 'https:' && !dev) fail('APP_URL must be https:// (secure cookies). For local development set TP_DEV=1');
  const secretBox = new SecretBox(env.TP_SECRET_KEY); // throws with a clear message
  const trust = env.TP_TRUST_PROXY?.trim();
  if (trust === 'true') fail('TP_TRUST_PROXY=true would trust any client-supplied X-Forwarded-For; give the hop count or proxy addresses');
  const hops = trust && /^\d+$/.test(trust) ? Number(trust) : null;
  const retentionH = Number(env.TP_RETENTION_HOURS ?? 168);
  if (!(retentionH > 0)) fail('TP_RETENTION_HOURS must be a positive number');
  const runner = env.TP_RUNNER ?? 'docker';
  if (runner !== 'docker' && runner !== 'inprocess') fail('TP_RUNNER must be docker or inprocess');
  if (runner === 'inprocess' && !dev) fail('TP_RUNNER=inprocess runs tests WITHOUT container isolation; only allowed with TP_DEV=1');
  if (roles.has('smtp') && !env.INBOX_DOMAIN) fail('the smtp role needs INBOX_DOMAIN');
  let smtp: import('../accounts/mailer.js').SmtpSettings | undefined;
  if (env.SMTP_URL || env.MAIL_FROM) { try { smtp = parseSmtp(env.SMTP_URL, env.MAIL_FROM); } catch (e: any) { fail(e.message); } }
  let betaCodes: Map<string, number | null> | undefined; try { betaCodes = parseBetaCodes(env.TP_BETA_CODES); } catch (e: any) { fail(e.message); }
  const opsEmail = env.TP_OPS_EMAIL?.trim() || undefined;
  const superAdmins = new Set((env.TP_SUPER_ADMINS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  for (const a of superAdmins) if (!/^[^\s<>@,;]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/.test(a)) fail(`TP_SUPER_ADMINS: "${a.slice(0, 80)}" is not an email address`);
  if (opsEmail && !/^[^\s<>@,;]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/.test(opsEmail)) fail('TP_OPS_EMAIL must be one email address');
  if (!smtp && !dev && roles.has('web')) fail('no email provider: set SMTP_URL (e.g. smtps://user:password@smtp.example.com:465) and MAIL_FROM. Signup and password-reset emails need it');
  const gh = [env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY, env.GITHUB_WEBHOOK_SECRET];
  if (gh.some(Boolean) && !gh.every(Boolean)) fail('GitHub App needs GITHUB_APP_ID, GITHUB_PRIVATE_KEY and GITHUB_WEBHOOK_SECRET together');
  if (env.GITHUB_WEBHOOK_SECRET && env.GITHUB_WEBHOOK_SECRET.length < 20) fail('GITHUB_WEBHOOK_SECRET must be at least 20 characters');
  const ghc = [env.GITHUB_APP_SLUG, env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET];
  if (ghc.some(Boolean) && (!ghc.every(Boolean) || !gh.every(Boolean))) fail('One-click GitHub connect needs GITHUB_APP_SLUG, GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET together, plus the three GitHub App variables');
  if (env.GITHUB_APP_SLUG && !/^[a-z0-9-]{1,100}$/.test(env.GITHUB_APP_SLUG)) fail('GITHUB_APP_SLUG must be the app\'s URL name (lowercase letters, digits, dashes)');
  if (!!env.WHATSAPP_TOKEN !== !!env.WHATSAPP_PHONE_ID) fail('WhatsApp alerts need WHATSAPP_TOKEN and WHATSAPP_PHONE_ID together');
  const whatsapp = env.WHATSAPP_TOKEN ? { token: env.WHATSAPP_TOKEN, phoneNumberId: env.WHATSAPP_PHONE_ID! } : undefined;
  const github = gh.every(Boolean) ? { appId: env.GITHUB_APP_ID!, privateKey: env.GITHUB_PRIVATE_KEY!.replace(/\\n/g, '\n'), webhookSecret: env.GITHUB_WEBHOOK_SECRET!, api: env.GITHUB_API,
    slug: env.GITHUB_APP_SLUG, clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET } : undefined;
  const warnings: string[] = [];
  if (roles.has('web') && !trust && !dev) warnings.push('TP_TRUST_PROXY is not set: if this server is behind a load balancer or proxy, every visitor appears to come from the proxy\'s address and shares one set of login/sign-up limits. Set TP_TRUST_PROXY to the number of proxy hops (e.g. 1).');
  return {
    github, whatsapp, warnings, dev, roles, smtp, betaCodes, opsEmail, superAdmins, appUrl, secretBox, runner, retentionMs: retentionH * 3_600_000,
    port: Number(env.PORT ?? 4000), host: env.HOST ?? '0.0.0.0',
    outRoot: resolve(env.TP_OUT_ROOT ?? 'output'),
    trustProxy: !trust ? false : hops !== null ? ((_a: string, i: number) => i < hops) : trust.split(',').map(s => s.trim()),
    workers: intEnv('TP_WORKERS', 2, 1, 64),
    inboxDomain: env.INBOX_DOMAIN?.toLowerCase(), smtpPort: intEnv('SMTP_PORT', 25, 1, 65535),
    allowPrivateTargets: env.ALLOW_PRIVATE_TARGETS === '1',
    migrate: env.TP_MIGRATE === '1',
    ai: readAiConfig(env),   // Phase 9: null = AI features off
  };
}

/** Production needs a real email provider: plug one in here (SES / Postmark / Resend...). */
function mailerFor(c: { dev: boolean; smtp?: import('../accounts/mailer.js').SmtpSettings }): Mailer {
  if (c.smtp) return new SmtpMailer(c.smtp);
  if (c.dev) return new ConsoleMailer();
  throw new Error('Refusing to start: no email provider configured (verification and reset emails). Set SMTP_URL and MAIL_FROM, or TP_DEV=1 to print emails to the log');
}

export async function main(env = process.env) {
  const c = readConfig(env);
  for (const w of c.warnings) console.warn('WARNING: ' + w);
  const db = createDb(env.DATABASE_URL);
  const mailer = c.roles.has('web') ? mailerFor(c) : undefined;
  if (mailer instanceof SmtpMailer && env.TP_SKIP_SMTP_CHECK !== '1') await mailer.verify().catch((e: Error) => { throw new Error('Refusing to start: ' + e.message); });
  if (c.migrate) { const applied = await migrate(db); console.log(applied.length ? `Applied migrations ${applied.join(', ')}` : 'Database up to date'); }
  const stops: Array<() => Promise<unknown>> = [];
  // after-run reports (PR/commit status on each code host + Always-on alerts); each host ignores runs from another host
  const makeReporter = () => {
    const gh = c.github ? new GitHubApp(db, null as any, { ...c.github, appUrl: c.appUrl, box: c.secretBox }) : undefined;
    const gl = new GitLab(db, null as any, c.secretBox, { appUrl: c.appUrl, allowPrivate: c.allowPrivateTargets });
    const bb = new Bitbucket(db, null as any, c.secretBox, { appUrl: c.appUrl });
    // each host's report() ignores runs that came from another host
    const ao = new AlwaysOn(db, c.secretBox, { appUrl: c.appUrl });
    const reporter = { report: async (id: string, org: string) => { await Promise.all([gh?.report(id, org), gl.report(id, org), bb.report(id, org), ao.reportRun(id, org)].map(p => Promise.resolve(p).catch(e => console.error('PR report failed:', e?.message)))); } };
    return reporter;
  };
  if (c.roles.has('web')) {
    const runnerReporter = makeReporter();
    const { app } = await buildPlatform({ db, onRunnerFinished: (id, org) => runnerReporter.report(id, org), ai: c.ai ? new AiClient(c.ai) : undefined, mailer: mailer!, betaCodes: c.betaCodes, opsEmail: c.opsEmail, superAdmins: c.superAdmins, appUrl: c.appUrl, secureCookies: !c.dev || c.appUrl.startsWith('https:'),
      trustProxy: c.trustProxy, logger: true, secretBox: c.secretBox, outRoot: c.outRoot, allowPrivateTargets: c.allowPrivateTargets, github: c.github, whatsapp: c.whatsapp, metricsToken: env.TP_METRICS_TOKEN, recorder: process.env.TP_RECORDER === '1' || (c.dev && process.env.TP_RECORDER !== '0') });
    await app.listen({ port: c.port, host: c.host });
    stops.push(() => app.close());
  }
  if (c.roles.has('worker')) {
    axeScript();   // Phase 7: refuse to start if the bundled axe-core isn't exactly the pinned version + sha256
    if (c.runner === 'docker') { const p = await checkContainerSetup(); if (p) throw new Error(`Refusing to start workers: ${p}`); }
    else console.warn('WARNING: TP_RUNNER=inprocess: runs are NOT isolated in containers. Development only.');
    for (let i = 0; i < c.workers; i++) {
      const domainsForWorker = new Domains(db);
      const reporter = makeReporter();
      const w = new Worker(db, c.secretBox, { ai: c.ai ?? undefined, approve: (org, url) => domainsForWorker.approvedForActive(org, url), verifiedHosts: org => domainsForWorker.verifiedHosts(org), onFinished: (id, org) => reporter.report(id, org), executor: c.runner === 'docker' ? containerExecutor : inProcessExecutor, outRoot: c.outRoot, allowPrivateTargets: c.allowPrivateTargets,
        inboxFor: c.inboxDomain ? run => createRunInbox(db, run, { domain: c.inboxDomain! }) : undefined });
      void w.loop(); stops.push(() => w.stop());
    }
  }
  if (c.roles.has('scheduler')) {
    const sDomains = new Domains(db); const sRuns = new Runs(db, sDomains, c.secretBox, { outRoot: c.outRoot, allowPrivateTargets: c.allowPrivateTargets });
    const sProjects = new Projects(db, sRuns, sDomains, c.secretBox, c.outRoot);
    const ao = new AlwaysOn(db, c.secretBox, { appUrl: c.appUrl, mailer, whatsapp: c.whatsapp, guard: c.allowPrivateTargets ? { allowPrivate: true } : undefined });
    const s = new Scheduler(db, { outRoot: c.outRoot, retentionMs: c.retentionMs, domains: sDomains, extra: [['inbox-prune', 600_000, () => pruneInbox(db)], ['probe-prune', 3_600_000, () => pruneProbes(db, c.outRoot)],
      ...ao.jobs((org, pid, actor) => sProjects.run(org, pid, actor))] }).start();
    stops.push(async () => { s.stop(); });
  }
  if (c.roles.has('smtp')) {
    const smtp = new InboxSmtpServer(db, { domain: c.inboxDomain! }); await smtp.listen(c.smtpPort, c.host);
    stops.push(() => smtp.close());
  }
  // Phase 1: shared-storage check. Every process leaves a probe in TP_OUT_ROOT; web servers verify they can read them all.
  const probe = async () => {
    await writeProbe(db, c.outRoot, [...c.roles].join(','));
    if (c.roles.has('web')) { const bad = await checkSharedStorage(db, c.outRoot);
      if (bad.length) { incr('storage_not_shared', bad.length); console.error(`[testpilot] STORAGE NOT SHARED: run files written by ${bad.join(', ')} are not visible in ${c.outRoot}. TP_OUT_ROOT must be one shared folder for all web and worker hosts (see RUNNING.md).`); } }
  };
  void probe().catch(e => console.error('[testpilot] storage probe failed:', e?.message ?? e));
  { const t = setInterval(() => { void probe().catch(() => {}); }, 5 * 60_000); t.unref(); stops.push(async () => clearInterval(t)); }
  // Phase 1: optional one-line JSON metrics log
  const logSec = Number(env.TP_METRICS_LOG_SEC ?? 0);
  if (logSec >= 10) { const t = setInterval(() => { void collectMetrics(db).then(m => console.log('[testpilot] metrics ' + JSON.stringify(m))).catch(() => {}); }, logSec * 1000); t.unref(); stops.push(async () => clearInterval(t)); }
  // Phase 1: stop everything in parallel (web stops accepting, workers drain up to TP_SHUTDOWN_GRACE_SEC); hard exit after grace + 30 s
  let closing = false;
  const shutdown = async () => {
    if (closing) return; closing = true;
    const grace = Number(env.TP_SHUTDOWN_GRACE_SEC ?? 60) * 1000;
    setTimeout(() => process.exit(1), grace + 30_000).unref();
    await Promise.all(stops.map(s => s().catch(() => {})));
    await db.end().catch(() => {}); process.exit(0);
  };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
  console.log(`TestPilot platform running: ${[...c.roles].join(', ')}`);
  return { shutdown };
}

if (process.argv[1] && /platform[\\/]main\.(ts|js)$/.test(process.argv[1])) main().catch(e => { console.error(e.message); process.exit(1); });
