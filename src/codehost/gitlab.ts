/**
 * Phase 6 step 2: GitLab merge requests (gitlab.com or self-hosted), on the shared PR rules in core.ts.
 *  - Link: owner gives the GitLab URL, project path/id and a project access token. The instance URL must pass the SAME
 *    SSRF guard as test targets (https only; no private addresses; checked again before every call; redirects refused).
 *    Proof of control: .testpilot.json on the default branch names this TestPilot project.
 *    A random webhook secret is returned ONCE; only its sha256 is stored. The token is stored encrypted.
 *  - Webhook: X-Gitlab-Token compared in constant time (hash vs hash); X-Gitlab-Event-UUID accepted once.
 *    Merge Request Hook (open / reopen / update with new commits) → project run; source project ≠ target project = fork.
 *  - Report: commit status + ONE MR note, updated in place. No line of a note can start with "/" (GitLab quick actions).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import { UUID, OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { Projects } from '../visual/projects.js';
import type { SecretBox } from '../platform/secrets.js';
import { assertUrlAllowed, guardedFetch, UrlBlockedError, type GuardOptions } from '../net/guard.js';
import { CodeHostCore, type Adapter, type Link, type State } from './core.js';

export interface GitLabOptions { allowPrivate?: boolean; guard?: GuardOptions; appUrl: string; }
const PATH_RE = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100}){1,5}$/;
const sha256 = (s: string) => createHash('sha256').update(s).digest();

export class GitLab implements Adapter {
  readonly host = 'gitlab' as const;
  readonly core: CodeHostCore;
  constructor(private db: Db, projects: Projects, private box: SecretBox, private o: GitLabOptions) { this.core = new CodeHostCore(db, projects, o.appUrl, box); }

  /** Validates an instance URL: https (http only in local dev/tests), no credentials/path tricks, SSRF guard. */
  async checkBase(raw: unknown): Promise<string> {
    let u: URL; try { u = new URL(String(raw ?? 'https://gitlab.com')); } catch { throw new OrgError('bad_request', 400, 'baseUrl must be a URL'); }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && this.o.allowPrivate)) throw new OrgError('bad_request', 400, 'baseUrl must use https');
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw new OrgError('bad_request', 400, 'baseUrl must be just the GitLab address, e.g. https://gitlab.example.com');
    try { await assertUrlAllowed(u.origin + '/', { ...this.o.guard, allowPrivate: !!this.o.allowPrivate }); }
    catch (e) { if (e instanceof UrlBlockedError) throw new OrgError('url_not_allowed', 400, e.message); throw e; }
    return u.origin;
  }

  private async call(base: string, token: string, method: string, path: string, body?: unknown): Promise<any> {
    await this.checkBase(base);
    // Round 21: the connection is PINNED to the address the guard just checked (no second DNS lookup = no rebinding to an
    // internal address with our token), and no redirects are followed (maxRedirects 0: a 3xx is an error below).
    let res: Response;
    try {
      res = await guardedFetch(`${base}/api/v4${path}`, { method, signal: AbortSignal.timeout(15_000),
        headers: { 'private-token': token, 'user-agent': 'TestPilot', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined },
        { ...this.o.guard, allowPrivate: !!this.o.allowPrivate }, 0, 5 * 1024 * 1024);
    } catch (e) { if (e instanceof UrlBlockedError) throw new OrgError('url_not_allowed', 400, e.message); throw new OrgError('gitlab_error', 502, 'Could not reach GitLab'); }
    const text = await res.text();
    if (!res.ok) throw new OrgError('gitlab_error', 502, `GitLab answered ${res.status} for ${method} ${path.split('?')[0]}`);
    try { return text ? JSON.parse(text) : {}; } catch { return text; }
  }
  private tokenOf(l: Link) { return this.box.open<{ token: string }>(String(l.id), l.token_enc as Buffer).token; }

  async link(orgId: string, projectId: string, userId: string, body: any) {
    const base = await this.checkBase(body?.baseUrl);
    const proj = String(body?.project ?? ''), token = String(body?.token ?? '');
    if (!UUID.test(projectId) || !((PATH_RE.test(proj) && proj.split('/').every(x => x !== '.' && x !== '..')) || /^[0-9]{1,12}$/.test(proj)) || token.length < 10 || token.length > 200 || /\s/.test(token))
      throw new OrgError('bad_request', 400, 'Send { baseUrl?, project: "group/name" or id, token }');
    if (!(await this.db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [projectId, orgId])).rows[0]) throw new OrgError('not_found', 404, 'Not found');
    const info = await this.call(base, token, 'GET', `/projects/${encodeURIComponent(proj)}`);
    const extId = Number(info?.id);
    if (!Number.isSafeInteger(extId) || extId <= 0) throw new OrgError('gitlab_error', 502, 'GitLab did not return a project id');
    let proof: any;
    try { const raw = await this.call(base, token, 'GET', `/projects/${extId}/repository/files/.testpilot.json/raw?ref=${encodeURIComponent(String(info.default_branch ?? 'main'))}`); proof = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { proof = null; }
    if (proof?.project !== projectId) throw new OrgError('not_verified', 403, `Commit .testpilot.json containing {"project": "${projectId}"} to the default branch, then link again`);
    const repoKey = `${base}#${extId}`; const secret = randomBytes(24).toString('base64url');
    const id = (await this.db.query(`SELECT id FROM host_links WHERE host = 'gitlab' AND repo_key = $1`, [repoKey])).rows[0]?.id ?? (await this.db.query(`SELECT gen_random_uuid() id`)).rows[0].id;
    await this.db.query(`INSERT INTO host_links (id, host, repo_key, repo_name, base_url, ext_id, token_enc, hook_secret_hash, project_id, org_id, linked_by) VALUES ($1,'gitlab',$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (host, repo_key) DO UPDATE SET repo_name = EXCLUDED.repo_name, token_enc = EXCLUDED.token_enc, hook_secret_hash = EXCLUDED.hook_secret_hash, project_id = EXCLUDED.project_id, org_id = EXCLUDED.org_id, linked_by = EXCLUDED.linked_by`,
      [id, repoKey, String(info.path_with_namespace ?? proj).slice(0, 300), base, String(extId), this.box.seal(id, { token }), sha256(secret), projectId, orgId, userId]);
    return { repo: info.path_with_namespace ?? proj, projectId, webhookUrl: `${this.o.appUrl}/gitlab/webhook`, webhookSecret: secret,
      note: 'Add a project webhook with this URL and secret token, for Merge request events. The secret is shown only now.' };
  }

  // ---- Adapter ----
  async findLink(repoKey: string): Promise<Link | undefined> {
    const r = (await this.db.query(`SELECT * FROM host_links WHERE host = 'gitlab' AND repo_key = $1`, [repoKey])).rows[0];
    return r ? { ...r, orgId: r.org_id, projectId: r.project_id, repoKey } : undefined;
  }
  setStatus(l: Link, sha: string, state: State, description: string, targetUrl: string) {
    const st = state === 'success' ? 'success' : state === 'pending' ? 'pending' : 'failed';   // GitLab has no "error"
    return this.call(String(l.base_url), this.tokenOf(l), 'POST', `/projects/${Number(l.ext_id)}/statuses/${sha}`, { state: st, name: 'TestPilot', description: description.slice(0, 140), target_url: targetUrl });
  }
  async commentId(l: Link, pr: number) { return (await this.db.query(`SELECT comment_id FROM host_comments WHERE host = 'gitlab' AND repo_key = $1 AND pr_number = $2`, [l.repoKey, pr])).rows[0]?.comment_id as string | undefined; }
  async postComment(l: Link, pr: number, body: string) {
    const n = await this.call(String(l.base_url), this.tokenOf(l), 'POST', `/projects/${Number(l.ext_id)}/merge_requests/${pr}/notes`, { body: noQuickActions(body) });
    await this.db.query(`INSERT INTO host_comments (host, repo_key, pr_number, comment_id) VALUES ('gitlab',$1,$2,$3) ON CONFLICT DO NOTHING`, [l.repoKey, pr, String(Number(n.id))]);
    return String(n.id);
  }
  editComment(l: Link, pr: number, id: string, body: string) {
    return this.call(String(l.base_url), this.tokenOf(l), 'PUT', `/projects/${Number(l.ext_id)}/merge_requests/${pr}/notes/${Number(id)}`, { body: noQuickActions(body) });
  }
  /** Code span: no backtick escape, no newline, and @ / # / ! / ~ / % / $ references broken (also outside rendering). */
  safe(s: string) { return '`' + s.replace(/[`\r\n]/g, '').replace(/([@#!~%$&])/g, '$1​').slice(0, 120) + '`'; }

  /** Verified webhook → shared rules. */
  async handle(event: string, p: any): Promise<string> {
    const base = originOf(p?.project?.web_url); const pid = Number(p?.project?.id);
    if (!base || !Number.isSafeInteger(pid) || pid <= 0) return 'ignored: repo not linked';
    return this.core.handle(this, `${base}#${pid}`, () => {
      if (event !== 'Merge Request Hook') return 'ignored: event';
      const a = p.object_attributes ?? {};
      const newCommits = a.action === 'open' || a.action === 'reopen' || (a.action === 'update' && !!a.oldrev);
      if (!newCommits) return 'ignored: event';
      const sha = String(a.last_commit?.id ?? '');
      if (!/^[0-9a-f]{40}$/.test(sha)) return 'ignored: no sha';
      const src = Number(a.source_project_id), tgt = Number(a.target_project_id);
      return { sha, pr: Number(a.iid) || null, fork: !(Number.isSafeInteger(src) && src === tgt && tgt === pid) };   // unknown = untrusted
    });
  }
  report(runId: string, orgId: string) { return this.core.report(this, runId, orgId); }

  /** Constant-time check of X-Gitlab-Token against the link's stored hash. */
  async verifyToken(p: any, header: unknown): Promise<boolean> {
    if (typeof header !== 'string' || header.length < 10 || header.length > 200) return false;
    const base = originOf(p?.project?.web_url); const pid = Number(p?.project?.id);
    const l = base && Number.isSafeInteger(pid) ? await this.findLink(`${base}#${pid}`) : undefined;
    const want: Buffer = l?.hook_secret_hash as Buffer ?? randomBytes(32);   // same work when unknown
    return timingSafeEqual(want, sha256(header)) && !!l;
  }
}

/** Lines starting with "/" in a GitLab note run quick actions (/close, /merge, /approve): never let one start that way. */
export const noQuickActions = (body: string) => body.split('\n').map(l => /^\s*\//.test(l) ? '​' + l : l).join('\n');
const originOf = (u: unknown) => { try { const x = new URL(String(u)); return x.protocol === 'https:' || x.protocol === 'http:' ? x.origin : undefined; } catch { return undefined; } };

export async function gitlabRoutes(app: FastifyInstance, db: Db, gl: GitLab, orgAccess: OrgAccess) {
  app.post('/orgs/:orgId/projects/:projectId/gitlab', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    try { return await gl.link(a.orgId, String((req.params as any).projectId), a.userId, req.body); }
    catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  });
  app.post('/gitlab/webhook', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const p = req.body as any;
    if (!p || typeof p !== 'object' || !(await gl.verifyToken(p, req.headers['x-gitlab-token']))) return reply.code(401).send({ error: 'bad_token' });
    const delivery = String(req.headers['x-gitlab-event-uuid'] ?? '');
    if (!/^[A-Za-z0-9-]{1,100}$/.test(delivery)) return reply.code(400).send({ error: 'no_delivery_id' });
    const fresh = await db.query(`INSERT INTO webhook_deliveries (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, ['gl:' + delivery]);
    if (!fresh.rowCount) return reply.code(200).send({ status: 'duplicate ignored' });
    try { return { status: await gl.handle(String(req.headers['x-gitlab-event'] ?? ''), p) }; }
    catch (e: any) {
      await db.query(`DELETE FROM webhook_deliveries WHERE delivery_id = $1`, ['gl:' + delivery]).catch(() => {});
      return reply.code(e instanceof OrgError ? e.status : 500).send({ error: 'could_not_handle', message: e instanceof OrgError ? e.message : undefined });
    }
  });
}
