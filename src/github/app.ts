/**
 * GitHub App integration (SCOPE-3 step 7).
 *  - Auth: app JWT (RS256, 9 min) -> short-lived installation tokens (cached until shortly before expiry). Nothing long-lived stored.
 *  - Linking: an org owner links a repo to a project; we only accept it if the repo itself contains
 *    .github/testpilot.json naming that project (proves write access to the repo; installation ids alone prove nothing).
 *  - Webhooks: HMAC-SHA256 signature checked in constant time on the RAW body; each delivery id accepted once (no replays).
 *      pull_request (opened/synchronize/reopened) -> project run, pending commit status
 *      deployment_status (success, environment_url) -> project run against the preview URL (read-only + no login unless verified)
 *    Fork PRs: never active, never with login credentials.
 *  - Results: commit status + ONE PR comment per PR, updated in place. The comment contains only our own wording, counts and
 *    sanitised page paths (no page titles/messages): a tested site can't inject links, mentions or markdown into it.
 */
import { createHash, createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withTx, type Db } from '../db/db.js';
import { UUID, OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { Projects } from '../visual/projects.js';
import { CodeHostCore, type Adapter, type Link, type State } from '../codehost/core.js';

export interface GitHubConfig { appId: string; privateKey: string; webhookSecret: string; api?: string; appUrl: string; /** Phase 15: signs diff-image links in PR comments */ box?: import('../platform/secrets.js').SecretBox;
  /** One-click connect (all three needed): the app's URL name and its OAuth client. `web` is github.com (tests point it elsewhere). */
  slug?: string; clientId?: string; clientSecret?: string; web?: string; }
const CONNECT_MINUTES = 10, MAX_PENDING = 10, MAX_REPO_PAGES = 5;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** owner/name with neither part "." or ".." (they'd change the API path: /repos/../x), each part percent-encoded for paths. */
const validRepo = (r: string) => REPO_RE.test(r) && r.split('/').every(p => p !== '.' && p !== '..');
const repoPath = (r: string) => r.split('/').map(encodeURIComponent).join('/');

export class GitHubApp implements Adapter {
  private tokens = new Map<number, { token: string; until: number }>();
  readonly core: CodeHostCore;
  constructor(private db: Db, private projects: Projects, private c: GitHubConfig) { this.core = new CodeHostCore(db, projects, c.appUrl, c.box); }
  private api() { return (this.c.api ?? 'https://api.github.com').replace(/\/+$/, ''); }

  private jwt() {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: this.c.appId })}`;
    return `${body}.${createSign('RSA-SHA256').update(body).sign(this.c.privateKey).toString('base64url')}`;
  }
  private async token(installationId: number) {
    const hit = this.tokens.get(installationId); if (hit && hit.until > Date.now()) return hit.token;
    const r = await this.call('POST', `/app/installations/${installationId}/access_tokens`, undefined, `Bearer ${this.jwt()}`);
    this.tokens.set(installationId, { token: r.token, until: Date.now() + 50 * 60_000 });
    return r.token as string;
  }
  private async call(method: string, path: string, body?: unknown, auth?: string, installationId?: number): Promise<any> {
    const res = await fetch(this.api() + path, { method, signal: AbortSignal.timeout(15_000), headers: { accept: 'application/vnd.github+json', 'user-agent': 'TestPilot',
      authorization: auth ?? `token ${await this.token(installationId!)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (!res.ok) throw new OrgError('github_error', 502, `GitHub answered ${res.status} for ${method} ${path.split('?')[0]}`);
    try { return text ? JSON.parse(text) : {}; } catch { return {}; }
  }

  /** Owner links a repo to a project. Proof of control: .github/testpilot.json in the repo names this project. */
  async link(orgId: string, projectId: string, userId: string, body: any) {
    const repo = String(body?.repo ?? ''), installationId = Number(body?.installationId);
    if (!UUID.test(projectId) || !validRepo(repo) || !Number.isSafeInteger(installationId) || installationId <= 0) throw new OrgError('bad_request', 400, 'Send { repo: "owner/name", installationId }');
    if (!(await this.db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [projectId, orgId])).rows[0]) throw new OrgError('not_found', 404, 'Not found');
    const info = await this.call('GET', `/repos/${repoPath(repo)}`, undefined, undefined, installationId);
    let proof: any;
    try { const f = await this.call('GET', `/repos/${repoPath(repo)}/contents/.github/testpilot.json`, undefined, undefined, installationId); proof = JSON.parse(Buffer.from(String(f.content ?? ''), 'base64').toString('utf8')); } catch { proof = null; }
    if (proof?.project !== projectId) throw new OrgError('not_verified', 403, `Commit .github/testpilot.json containing {"project": "${projectId}"} to ${repo}, then link again`);
    await this.saveLink(Number(info.id), info.full_name ?? repo, installationId, projectId, orgId, userId);
    return { repo: info.full_name ?? repo, projectId };
  }
  private async saveLink(repoId: number, fullName: string, installationId: number, projectId: string, orgId: string, userId: string, q: { query: (sql: string, p: unknown[]) => Promise<unknown> } = this.db) {
    await q.query(`INSERT INTO repo_links (repo_id, repo_full_name, installation_id, project_id, org_id, linked_by) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (repo_id) DO UPDATE SET repo_full_name = EXCLUDED.repo_full_name, installation_id = EXCLUDED.installation_id, project_id = EXCLUDED.project_id, org_id = EXCLUDED.org_id, linked_by = EXCLUDED.linked_by`,
      [repoId, fullName, installationId, projectId, orgId, userId]);
  }

  // ---- One-click connect ----
  // The installation_id GitHub puts in the redirect is just a number anyone can type, so it proves nothing. Proof is:
  //  (1) state: random, single-use, 10 minutes, bound to the owner who started it from this project;
  //  (2) the person's own GitHub authorisation (the OAuth code GitHub adds when "Request user authorization during
  //      installation" is on) must see that installation, and only repos they can PUSH to are offered (same bar as
  //      committing .github/testpilot.json). The user token is used once and never stored or logged.
  connectEnabled() { return !!(this.c.slug && this.c.clientId && this.c.clientSecret); }
  private web() { return (this.c.web ?? 'https://github.com').replace(/\/+$/, ''); }

  async connectStart(orgId: string, projectId: string, userId: string) {
    if (!this.connectEnabled()) throw new OrgError('not_configured', 501, 'One-click GitHub connect is not set up on this server (GITHUB_APP_SLUG, GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET).');
    if (!UUID.test(projectId) || !(await this.db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [projectId, orgId])).rows[0]) throw new OrgError('not_found', 404, 'Not found');
    await this.db.query(`DELETE FROM github_connects WHERE expires_at < now() - interval '1 day'`).catch(() => {});
    const pending = (await this.db.query(`SELECT count(*)::int n FROM github_connects WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()`, [userId])).rows[0].n;
    if (pending >= MAX_PENDING) throw new OrgError('too_many', 429, 'Too many GitHub connections started in the last few minutes. Wait 10 minutes and try again.');
    const state = randomBytes(32).toString('base64url');
    await this.db.query(`INSERT INTO github_connects (state_hash, org_id, project_id, user_id, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5))`, [sha256(state), orgId, projectId, userId, CONNECT_MINUTES]);
    return { installUrl: `${this.web()}/apps/${encodeURIComponent(this.c.slug!)}/installations/new?state=${state}` };
  }

  /** GitHub's redirect back. Returns where to send the browser; throws OrgError with a plain-words message. */
  async connectReturn(userId: string, q: any): Promise<string> {
    const state = String(q?.state ?? ''), code = String(q?.code ?? ''), installationId = Number(q?.installation_id);
    if (!this.connectEnabled()) throw new OrgError('not_configured', 501, 'One-click GitHub connect is not set up on this server.');
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new OrgError('bad_request', 400, 'Start from the "Connect GitHub" button on your TestPilot project.');
    if (!Number.isSafeInteger(installationId) || installationId <= 0) throw new OrgError('bad_request', 400, 'GitHub did not say which installation this is. Try "Connect GitHub" again.');
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(code)) throw new OrgError('bad_request', 400, 'GitHub did not send an authorisation code. The server operator must turn on "Request user authorization (OAuth) during installation" for the GitHub App.');
    // Claim the state atomically: one use, by the same person, before it expires.
    const row = (await this.db.query(`UPDATE github_connects SET installation_id = $3 WHERE state_hash = $1 AND user_id = $2 AND installation_id IS NULL AND used_at IS NULL AND expires_at > now()
      RETURNING id, org_id, project_id`, [sha256(state), userId, installationId])).rows[0];
    if (!row) throw new OrgError('expired', 400, 'This GitHub link has expired or was already used, or you started it while logged in as someone else. Try "Connect GitHub" again.');
    if (!(await this.db.query(`SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2 AND role = 'owner'`, [row.org_id, userId])).rows[0]) throw new OrgError('forbidden', 403, 'Only an organisation owner can connect GitHub.');
    const repos = await this.pushableRepos(code, installationId);
    if (!repos.length) throw new OrgError('no_repos', 400, 'You gave TestPilot access only to repositories you cannot push to (or none). Choose at least one repository you can push to and try again.');
    await this.db.query(`UPDATE github_connects SET repos = $2 WHERE id = $1`, [row.id, JSON.stringify(repos)]);
    const page = `/app/orgs/${row.org_id}/projects/${row.project_id}`;
    if (repos.length === 1) { await this.connectLink(row.org_id, row.project_id, userId, row.id, { repoId: repos[0].id }); return `${page}?github=linked`; }
    return `${page}?github=${row.id}`;
  }

  private async pushableRepos(code: string, installationId: number) {
    const res = await fetch(this.web() + '/login/oauth/access_token', { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'TestPilot' },
      body: JSON.stringify({ client_id: this.c.clientId, client_secret: this.c.clientSecret, code }) }).catch(() => null);
    const tok = res && res.ok ? await res.json().catch(() => null) : null;
    if (typeof tok?.access_token !== 'string' || !tok.access_token) throw new OrgError('github_error', 502, 'GitHub did not accept the authorisation. Try "Connect GitHub" again.');
    const out: Array<{ id: number; fullName: string }> = [];
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      let r: any;
      try { r = await this.call('GET', `/user/installations/${installationId}/repositories?per_page=100&page=${page}`, undefined, `Bearer ${tok.access_token}`); }
      catch { throw new OrgError('not_yours', 403, 'Your GitHub account cannot see that installation. Install the app yourself, or ask whoever installed it to add you.'); }
      const list = Array.isArray(r?.repositories) ? r.repositories : [];
      for (const x of list) if (Number.isSafeInteger(x?.id) && x.id > 0 && typeof x.full_name === 'string' && validRepo(x.full_name) && (x.permissions?.push === true || x.permissions?.admin === true)) out.push({ id: x.id, fullName: x.full_name });
      if (list.length < 100) break;
    }
    return out;
  }

  private async pendingConnect(orgId: string, projectId: string, userId: string, id: string) {
    if (!UUID.test(id) || !UUID.test(projectId)) return undefined;
    return (await this.db.query(`SELECT id, installation_id, repos FROM github_connects WHERE id = $1 AND org_id = $2 AND project_id = $3 AND user_id = $4
      AND used_at IS NULL AND installation_id IS NOT NULL AND repos IS NOT NULL AND expires_at > now()`, [id, orgId, projectId, userId])).rows[0];
  }
  async connectRepos(orgId: string, projectId: string, userId: string, id: string) {
    const c = await this.pendingConnect(orgId, projectId, userId, id);
    if (!c) throw new OrgError('expired', 404, 'This GitHub connection has expired or was already used. Try "Connect GitHub" again.');
    return { repos: c.repos };
  }
  async connectLink(orgId: string, projectId: string, userId: string, id: string, body: any) {
    const repoId = Number(body?.repoId);
    if (!Number.isSafeInteger(repoId) || repoId <= 0) throw new OrgError('bad_request', 400, 'Send { repoId }');
    const c = await this.pendingConnect(orgId, projectId, userId, id);
    if (!c) throw new OrgError('expired', 404, 'This GitHub connection has expired or was already used. Try "Connect GitHub" again.');
    const repo = (c.repos as Array<{ id: number; fullName: string }>).find(r => r.id === repoId);
    if (!repo) throw new OrgError('bad_request', 400, 'Pick one of the repositories listed.');
    return withTx(this.db, async tx => {
      const used = await tx.query(`UPDATE github_connects SET used_at = now() WHERE id = $1 AND used_at IS NULL`, [c.id]);
      if (!used.rowCount) throw new OrgError('expired', 404, 'This GitHub connection was already used.');
      await this.saveLink(repo.id, repo.fullName, Number(c.installation_id), projectId, orgId, userId, tx);
      return { repo: repo.fullName, projectId };
    });
  }

  verifySignature(raw: Buffer, header: unknown) {
    if (typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
    const want = createHmac('sha256', this.c.webhookSecret).update(raw).digest();
    return timingSafeEqual(want, Buffer.from(header.slice(7), 'hex'));
  }

  // ---- Adapter for the shared PR rules (src/codehost/core.ts) ----
  readonly host = 'github' as const;
  async findLink(repoKey: string): Promise<Link | undefined> {
    if (!/^[0-9]{1,18}$/.test(repoKey)) return undefined;
    const r = (await this.db.query(`SELECT * FROM repo_links WHERE repo_id = $1`, [Number(repoKey)])).rows[0];
    return r ? { ...r, orgId: r.org_id, projectId: r.project_id, repoKey } : undefined;
  }
  setStatus(link: Link, sha: string, state: State, description: string, targetUrl: string) {
    return this.call('POST', `/repos/${repoPath(String(link.repo_full_name))}/statuses/${sha}`, { state, description: description.slice(0, 140), context: 'TestPilot', target_url: targetUrl }, undefined, Number(link.installation_id));
  }
  async commentId(link: Link, pr: number) {
    const r = (await this.db.query(`SELECT comment_id FROM pr_comments WHERE repo_id = $1 AND pr_number = $2`, [Number(link.repo_id), pr])).rows[0];
    return r ? String(r.comment_id) : undefined;
  }
  async postComment(link: Link, pr: number, body: string) {
    const c = await this.call('POST', `/repos/${repoPath(String(link.repo_full_name))}/issues/${pr}/comments`, { body }, undefined, Number(link.installation_id));
    await this.db.query(`INSERT INTO pr_comments (repo_id, pr_number, comment_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [Number(link.repo_id), pr, Number(c.id)]);
    return String(c.id);
  }
  editComment(link: Link, _pr: number, commentId: string, body: string) {
    return this.call('PATCH', `/repos/${repoPath(String(link.repo_full_name))}/issues/comments/${Number(commentId)}`, { body }, undefined, Number(link.installation_id));
  }
  safe(s: string) { return '`' + s.replace(/[`\r\n]/g, '').replace(/@/g, '@\u200b').slice(0, 120) + '`'; }   // no code-span escape, no mentions

  /** Handles a verified, first-seen webhook. Returns what it did (for logs/tests). */
  async handle(event: string, p: any): Promise<string> {
    const repoId = Number(p?.repository?.id);
    if (!Number.isSafeInteger(repoId) || repoId <= 0) return 'ignored: repo not linked';
    return this.core.handle(this, String(repoId), () => {
      let sha: string, pr: number | null = null, fork = false, url: string | undefined;
      if (event === 'pull_request' && ['opened', 'synchronize', 'reopened'].includes(p.action)) {
        sha = String(p.pull_request?.head?.sha ?? ''); pr = Number(p.pull_request?.number) || null;
        fork = p.pull_request?.head?.repo?.full_name !== p.repository?.full_name;
      } else if (event === 'deployment_status' && p.deployment_status?.state === 'success' && typeof p.deployment_status?.environment_url === 'string') {
        sha = String(p.deployment?.sha ?? ''); url = p.deployment_status.environment_url;
        fork = true;   // previews are ALWAYS untrusted (round 16): a fork's code may have built them
      } else return 'ignored: event';
      if (!/^[0-9a-f]{40}$/.test(sha)) return 'ignored: no sha';
      return { sha, pr, fork, url };
    });
  }

  /** After a run finished: commit status + the PR's single comment. */
  report(runId: string, orgId: string) { return this.core.report(this, runId, orgId); }
}

export async function githubRoutes(app: FastifyInstance, db: Db, gh: GitHubApp, orgAccess: OrgAccess) {
  app.post('/orgs/:orgId/projects/:projectId/github', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    try { return await gh.link(a.orgId, String((req.params as any).projectId), a.userId, req.body); }
    catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  });
  const fail = (reply: any, e: unknown) => { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; };
  // One-click connect (see GitHubApp.connectStart).
  app.post('/orgs/:orgId/projects/:projectId/github/connect', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    try { return await gh.connectStart(a.orgId, String((req.params as any).projectId), a.userId); } catch (e) { return fail(reply, e); }
  });
  app.get('/orgs/:orgId/projects/:projectId/github/connect/:id', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return; const p = req.params as any;
    try { return await gh.connectRepos(a.orgId, String(p.projectId), a.userId, String(p.id)); } catch (e) { return fail(reply, e); }
  });
  app.post('/orgs/:orgId/projects/:projectId/github/connect/:id', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return; const p = req.params as any;
    try { return await gh.connectLink(a.orgId, String(p.projectId), a.userId, String(p.id), req.body); } catch (e) { return fail(reply, e); }
  });
  // GitHub's Setup/Callback URL. A top-level GET from github.com: the SameSite=Lax session cookie comes along.
  app.get('/github/setup', async (req, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');   // the code must not leak via Referer or caches
    if (!req.session) return reply.redirect('/login?next=' + encodeURIComponent(req.url));
    try { return reply.redirect(await gh.connectReturn(req.session.userId, req.query)); }
    catch (e) { if (!(e instanceof OrgError)) throw e; return reply.code(e.status).type('text/plain; charset=utf-8').send(`Could not connect GitHub: ${e.message}`); }
  });
  // Webhook: its own content parser so the signature is checked on the exact raw bytes.
  await app.register(async inst => {
    inst.removeAllContentTypeParsers();
    inst.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    inst.post('/github/webhook', async (req, reply) => {
      const raw = req.body as Buffer;
      if (!Buffer.isBuffer(raw) || !gh.verifySignature(raw, req.headers['x-hub-signature-256'])) return reply.code(401).send({ error: 'bad_signature' });
      const delivery = String(req.headers['x-github-delivery'] ?? '');
      if (!/^[A-Za-z0-9-]{1,100}$/.test(delivery)) return reply.code(400).send({ error: 'no_delivery_id' });
      const fresh = await db.query(`INSERT INTO webhook_deliveries (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, [delivery]);
      if (!fresh.rowCount) return reply.code(200).send({ status: 'duplicate ignored' });
      await db.query(`DELETE FROM webhook_deliveries WHERE received_at < now() - interval '7 days'`).catch(() => {});
      let payload: any; try { payload = JSON.parse(raw.toString('utf8')); } catch { return reply.code(400).send({ error: 'bad_json' }); }
      try { return { status: await gh.handle(String(req.headers['x-github-event'] ?? ''), payload) }; }
      catch (e: any) {
        await db.query(`DELETE FROM webhook_deliveries WHERE delivery_id = $1`, [delivery]).catch(() => {});   // failed: GitHub's redelivery must work
        return reply.code(e instanceof OrgError ? e.status : 500).send({ error: 'could_not_handle', message: e instanceof OrgError ? e.message : undefined }); }
    });
  });
}
