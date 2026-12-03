/**
 * The Phase 2 platform server (accounts, orgs, keys, domains, runs, dashboard), as a factory so tests can build it
 * against a throwaway database without opening ports.
 */
import Fastify from 'fastify';
import sjson from 'secure-json-parse';
import type { Db } from '../db/db.js';
import { Accounts } from '../accounts/service.js';
import { HashBusyError } from '../accounts/hashpool.js';
import { authRoutes } from '../accounts/routes.js';
import type { Mailer } from '../accounts/mailer.js';
import { Orgs } from '../orgs/service.js';
import { orgRoutes, makeOrgAccess } from '../orgs/routes.js';
import { ApiKeys } from '../keys/service.js';
import { keyRoutes, makeKeyAccess } from '../keys/routes.js';
import { Domains, type DomainDeps } from '../domains/service.js';
import { domainRoutes } from '../domains/routes.js';
import { Runs } from '../runs/service.js';
import { runRoutes } from '../runs/routes.js';
import { SecretBox } from './secrets.js';
import type { GuardOptions } from '../net/guard.js';
import { dashboardRoutes } from '../dashboard/routes.js';
import { ApiSpecs, apiSpecRoutes } from '../api-testing/specs-service.js';
import { Projects, projectRoutes } from '../visual/projects.js';
import { GitLab, gitlabRoutes } from '../codehost/gitlab.js';
import { Bitbucket, bitbucketRoutes } from '../codehost/bitbucket.js';
import { codeHostRoutes } from '../codehost/routes.js';
import { aiRoutes } from '../ai/routes.js';
import { Recorder } from '../recorder/recorder.js';
import { recorderRoutes } from '../recorder/routes.js';
import { importRoutes } from '../importer/routes.js';
import { muteRoutes } from '../visual/mutes.js';
import { healthRoutes } from './metrics.js';
import { AlwaysOn } from '../alwayson/service.js';
import { alwaysOnRoutes } from '../alwayson/routes.js';
import { reportRoutes } from '../report/routes.js';
import { runnerRoutes } from '../runner-api/routes.js';
import { signedFileRoutes } from '../codehost/signed-files.js';
import { GitHubApp, githubRoutes, type GitHubConfig } from '../github/app.js';
import { feedbackRoutes } from '../feedback/routes.js';
import { Admin } from '../admin/service.js';
import { adminRoutes } from '../admin/routes.js';
import { AdminAuth } from '../admin/auth.js';
import { accountRoutes } from '../accounts/account.js';

export interface PlatformOptions {
  /** SCOPE-11: private beta invite codes (see parseBetaCodes) */
  betaCodes?: Map<string, number | null>;
  /** SCOPE-11: where in-app feedback is emailed */
  opsEmail?: string;
  /** Phase 14: alerts + PR reports after a self-hosted runner posts its result. */
  onRunnerFinished?: (runId: string, orgId: string) => Promise<void>;
  db: Db;
  mailer: Mailer;
  appUrl: string;
  secureCookies?: boolean;          // default: true when appUrl is https
  trustProxy?: boolean | string[] | ((addr: string, hop: number) => boolean);
  now?: () => Date;
  logger?: boolean;
  domainDeps?: DomainDeps;          // tests: fake DNS / local stand-in sites
  secretBox: SecretBox;
  outRoot: string;                  // run files live in <outRoot>/<run id>/
  allowPrivateTargets?: boolean;    // self-hosted / dev only
  guard?: GuardOptions;             // tests: DNS stand-ins for public sites
  github?: Omit<GitHubConfig, 'appUrl'>;
  /** Phase 9: AI features (magic pencil, plain-language test instructions). Undefined = off. */
  ai?: import('../ai/provider.js').AiClient;
  /** Bitbucket API base (tests point it at a stand-in server). Default https://api.bitbucket.org/2.0 */
  bitbucketApi?: string;
  /** Phase 10: record tests by clicking (Chrome in the web process). Default off. */
  recorder?: boolean;
  /** Phase 1: total waiting runs across all orgs (default TP_MAX_QUEUED_TOTAL / 500) */
  maxQueuedTotal?: number;
  /** Round 28: waiting/running runs per person across all orgs (default TP_MAX_ACTIVE_PER_USER / 20) */
  maxActivePerUser?: number;
  /** Phase 1: Bearer token for /internal/metrics (unset = endpoint off) */
  metricsToken?: string;
  /** Phase 12: WhatsApp Cloud API for alerts (optional) */
  whatsapp?: import('../alwayson/service.js').WhatsAppConfig;
}

export async function buildPlatform(o: PlatformOptions) {
  const app = Fastify({
    logger: o.logger ? { serializers: { req: (r: any) => ({ method: r.method, url: String(r.url).split('?')[0], remoteAddress: r.ip }) } } : false,
    bodyLimit: 16 * 1024,
    trustProxy: o.trustProxy ?? false,
  });
  // JSON bodies: an EMPTY body is allowed (POST /auth/logout from fetch sends the header without a body);
  // __proto__ / constructor.prototype keys are rejected (prototype poisoning), like Fastify's default parser.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, sjson.parse(body as string, undefined, { protoAction: 'error', constructorAction: 'error' })); }
    catch { const e: any = new Error('bad json'); e.statusCode = 400; done(e, undefined); }
  });
  // Never leak internals: unexpected errors become a generic 500 (details only in the server log).
  app.setErrorHandler((e: any, req, reply) => {
    if (e instanceof HashBusyError) return reply.code(503).header('retry-after', '5').send({ error: 'busy', message: e.message });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ? 'json_required' : 'bad_request' });
    req.log?.error?.(e);
    if (!o.logger) console.error('[testpilot] request failed:', e?.message ?? e);
    return reply.code(500).send({ error: 'internal_error' });
  });
  const https = o.appUrl.startsWith('https:');
  app.addHook('onSend', async (_req, reply) => {
    // Browsers that have seen this only ever use HTTPS for this host for a year (never sent on plain-HTTP dev setups).
    if (https) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-content-type-options', 'nosniff');
    if (reply.statusCode === 429 && !reply.getHeader('retry-after')) reply.header('retry-after', '60');   // Phase 1: every 429 says when to retry
    reply.header('referrer-policy', 'no-referrer');          // tokens in /verify-email?token=... never leak via Referer
    reply.header('cache-control', 'no-store');
  });
  const accounts = new Accounts(o.db, o.mailer, { appUrl: o.appUrl, now: o.now, betaCodes: o.betaCodes });
  const secureCookies = o.secureCookies ?? o.appUrl.startsWith('https:');
  await authRoutes(app, accounts, { appUrl: o.appUrl, secureCookies });
  const orgs = new Orgs(o.db, o.mailer, { appUrl: o.appUrl, now: o.now });
  const orgAccess = makeOrgAccess(orgs);
  await feedbackRoutes(app, o.db, o.mailer, { opsEmail: o.opsEmail, appUrl: o.appUrl });
  const adminAuth = new AdminAuth(o.db, o.secretBox, { now: o.now });
  await adminRoutes(app, new Admin(o.db, accounts, orgs, o.betaCodes), adminAuth, { secureCookies });
  await accountRoutes(app, accounts, o.db);
  await orgRoutes(app, orgs, orgAccess);
  const keys = new ApiKeys(o.db, { now: o.now });
  const keyAccess = makeKeyAccess(keys);
  await keyRoutes(app, keys, orgAccess, keyAccess);
  const domains = new Domains(o.db, { now: o.now, ...o.domainDeps });
  await domainRoutes(app, domains, orgAccess);
  const runs = new Runs(o.db, domains, o.secretBox, { maxQueuedTotal: o.maxQueuedTotal, maxActivePerUser: o.maxActivePerUser, outRoot: o.outRoot, allowPrivateTargets: o.allowPrivateTargets, now: o.now, guard: o.guard });
  await runRoutes(app, runs, orgAccess, keyAccess);
  const apiSpecs = new ApiSpecs(o.db);
  await apiSpecRoutes(app, apiSpecs, orgAccess, keyAccess);
  const projects = new Projects(o.db, runs, domains, o.secretBox, o.outRoot);
  await projectRoutes(app, o.db, projects, o.outRoot, orgAccess, keyAccess);
  const github = o.github ? new GitHubApp(o.db, projects, { ...o.github, appUrl: o.appUrl, box: o.secretBox }) : undefined;
  if (github) await githubRoutes(app, o.db, github, orgAccess);
  const gitlab = new GitLab(o.db, projects, o.secretBox, { appUrl: o.appUrl, allowPrivate: o.allowPrivateTargets, guard: o.guard });
  await gitlabRoutes(app, o.db, gitlab, orgAccess);
  const bitbucket = new Bitbucket(o.db, projects, o.secretBox, { appUrl: o.appUrl, api: o.bitbucketApi });
  await bitbucketRoutes(app, o.db, bitbucket, orgAccess);
  await codeHostRoutes(app, o.db, orgAccess);
  await aiRoutes(app, o.db, o.ai, orgAccess);
  const recorder = new Recorder({ guard: o.guard, allowPrivate: o.allowPrivateTargets, enabled: !!o.recorder });
  app.addHook('onClose', async () => { await recorder.close(); });
  await recorderRoutes(app, o.db, recorder, orgAccess);
  await importRoutes(app, o.db, orgAccess);
  await muteRoutes(app, o.db, orgAccess);
  const alwaysOn = new AlwaysOn(o.db, o.secretBox, { appUrl: o.appUrl, guard: o.guard, mailer: o.mailer, whatsapp: o.whatsapp });
  await alwaysOnRoutes(app, o.db, alwaysOn, orgAccess);
  await reportRoutes(app, o.db, o.ai, orgAccess);
  await runnerRoutes(app, o.db, o.secretBox, orgAccess, o.onRunnerFinished ?? (async (id, org) => { await alwaysOn.reportRun(id, org); }));
  await signedFileRoutes(app, o.db, o.secretBox, o.outRoot);
  await healthRoutes(app, o.db, { token: o.metricsToken, extra: () => ({ recorderSessions: recorder.count }) });
  await dashboardRoutes(app);
  const flush = async () => { await accounts.flush(); await orgs.flush(); };
  return { app, accounts, adminAuth, orgs, orgAccess, keys, keyAccess, domains, runs, apiSpecs, projects, github, gitlab, bitbucket, flush };
}
