/**
 * Phase 6 step 3: Bitbucket Cloud pull requests, on the shared PR rules in core.ts.
 *  - Link: owner gives "workspace/repo" and a repository access token. API host is fixed (api.bitbucket.org), never user input.
 *    Proof of control: .testpilot.json on the main branch names this TestPilot project. A random webhook secret is returned
 *    ONCE; it's stored encrypted (Bitbucket signs with HMAC, so it must be recoverable). The token is stored encrypted.
 *  - Webhook: X-Hub-Signature (sha256 HMAC of the RAW body) in constant time; X-Request-UUID accepted once.
 *    pullrequest:created / :updated → project run; source repo ≠ destination repo (or unknown) = fork = untrusted.
 *    Short commit hashes in payloads are resolved to the full hash through the API.
 *  - Report: build status + ONE PR comment, updated in place.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import { UUID, OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { Projects } from '../visual/projects.js';
import type { SecretBox } from '../platform/secrets.js';
import { CodeHostCore, type Adapter, type Link, type State } from './core.js';

export interface BitbucketOptions { api?: string; appUrl: string; }
const PART = /^[A-Za-z0-9_.-]{1,100}$/;
const validRepo = (r: string) => { const p = r.split('/'); return p.length === 2 && p.every(x => PART.test(x) && x !== '.' && x !== '..'); };
const repoPath = (r: string) => r.split('/').map(encodeURIComponent).join('/');
const UUID_BRACED = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/;

export class Bitbucket implements Adapter {
  readonly host = 'bitbucket' as const;
  readonly core: CodeHostCore;
  constructor(private db: Db, projects: Projects, private box: SecretBox, private o: BitbucketOptions) { this.core = new CodeHostCore(db, projects, o.appUrl, box); }
  private api() { return (this.o.api ?? 'https://api.bitbucket.org/2.0').replace(/\/+$/, ''); }

  private async call(token: string, method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(this.api() + path, { method, redirect: 'manual', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': 'TestPilot', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (!res.ok) throw new OrgError('bitbucket_error', 502, `Bitbucket answered ${res.status} for ${method} ${path.split('?')[0]}`);
    try { return text ? JSON.parse(text) : {}; } catch { return text; }
  }
  private tokenOf(l: Link) { return this.box.open<{ token: string }>(String(l.id), l.token_enc as Buffer).token; }

  async link(orgId: string, projectId: string, userId: string, body: any) {
    const repo = String(body?.repo ?? ''), token = String(body?.token ?? '');
    if (!UUID.test(projectId) || !validRepo(repo) || token.length < 10 || token.length > 500 || /\s/.test(token)) throw new OrgError('bad_request', 400, 'Send { repo: "workspace/name", token }');
    if (!(await this.db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [projectId, orgId])).rows[0]) throw new OrgError('not_found', 404, 'Not found');
    const info = await this.call(token, 'GET', `/repositories/${repoPath(repo)}`);
    const uuid = String(info?.uuid ?? '');
    if (!UUID_BRACED.test(uuid)) throw new OrgError('bitbucket_error', 502, 'Bitbucket did not return a repository id');
    let proof: any;
    try { const raw = await this.call(token, 'GET', `/repositories/${repoPath(repo)}/src/${encodeURIComponent(String(info.mainbranch?.name ?? 'main'))}/.testpilot.json`); proof = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { proof = null; }
    if (proof?.project !== projectId) throw new OrgError('not_verified', 403, `Commit .testpilot.json containing {"project": "${projectId}"} to the main branch, then link again`);
    const name = validRepo(String(info.full_name ?? '')) ? String(info.full_name) : repo;
    const secret = randomBytes(24).toString('base64url');
    const id = (await this.db.query(`SELECT id FROM host_links WHERE host = 'bitbucket' AND repo_key = $1`, [uuid])).rows[0]?.id ?? (await this.db.query(`SELECT gen_random_uuid() id`)).rows[0].id;
    await this.db.query(`INSERT INTO host_links (id, host, repo_key, repo_name, base_url, ext_id, token_enc, hook_secret_enc, project_id, org_id, linked_by) VALUES ($1,'bitbucket',$2,$3,$4,$3,$5,$6,$7,$8,$9)
      ON CONFLICT (host, repo_key) DO UPDATE SET repo_name = EXCLUDED.repo_name, ext_id = EXCLUDED.ext_id, token_enc = EXCLUDED.token_enc, hook_secret_enc = EXCLUDED.hook_secret_enc, project_id = EXCLUDED.project_id, org_id = EXCLUDED.org_id, linked_by = EXCLUDED.linked_by`,
      [id, uuid, name, this.api(), this.box.seal(id, { token }), this.box.seal(id + ':hook', { secret }), projectId, orgId, userId]);
    return { repo: name, projectId, webhookUrl: `${this.o.appUrl}/bitbucket/webhook`, webhookSecret: secret,
      note: 'Add a repository webhook with this URL and secret, for Pull request: Created and Updated. The secret is shown only now.' };
  }

  // ---- Adapter ----
  async findLink(repoKey: string): Promise<Link | undefined> {
    if (!UUID_BRACED.test(repoKey)) return undefined;
    const r = (await this.db.query(`SELECT * FROM host_links WHERE host = 'bitbucket' AND repo_key = $1`, [repoKey])).rows[0];
    return r ? { ...r, orgId: r.org_id, projectId: r.project_id, repoKey } : undefined;
  }
  setStatus(l: Link, sha: string, state: State, description: string, targetUrl: string) {
    const st = state === 'success' ? 'SUCCESSFUL' : state === 'pending' ? 'INPROGRESS' : 'FAILED';
    return this.call(this.tokenOf(l), 'POST', `/repositories/${repoPath(String(l.ext_id))}/commit/${sha}/statuses/build`, { key: 'TESTPILOT', state: st, name: 'TestPilot', description: description.slice(0, 140), url: targetUrl });
  }
  async commentId(l: Link, pr: number) { return (await this.db.query(`SELECT comment_id FROM host_comments WHERE host = 'bitbucket' AND repo_key = $1 AND pr_number = $2`, [l.repoKey, pr])).rows[0]?.comment_id as string | undefined; }
  async postComment(l: Link, pr: number, body: string) {
    const c = await this.call(this.tokenOf(l), 'POST', `/repositories/${repoPath(String(l.ext_id))}/pullrequests/${pr}/comments`, { content: { raw: body } });
    await this.db.query(`INSERT INTO host_comments (host, repo_key, pr_number, comment_id) VALUES ('bitbucket',$1,$2,$3) ON CONFLICT DO NOTHING`, [l.repoKey, pr, String(Number(c.id))]);
    return String(c.id);
  }
  editComment(l: Link, pr: number, id: string, body: string) {
    return this.call(this.tokenOf(l), 'PUT', `/repositories/${repoPath(String(l.ext_id))}/pullrequests/${pr}/comments/${Number(id)}`, { content: { raw: body } });
  }
  safe(s: string) { return '`' + s.replace(/[`\r\n]/g, '').replace(/([@#])/g, '$1​').slice(0, 120) + '`'; }

  async verifySignature(p: any, raw: Buffer, header: unknown): Promise<boolean> {
    if (typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
    const l = await this.findLink(String(p?.repository?.uuid ?? ''));
    const secret = l?.hook_secret_enc ? this.box.open<{ secret: string }>(String(l.id) + ':hook', l.hook_secret_enc as Buffer).secret : randomBytes(24).toString('hex');
    return timingSafeEqual(createHmac('sha256', secret).update(raw).digest(), Buffer.from(header.slice(7), 'hex')) && !!l;
  }

  async handle(event: string, p: any): Promise<string> {
    const repoKey = String(p?.repository?.uuid ?? '');
    if (!UUID_BRACED.test(repoKey)) return 'ignored: repo not linked';
    return this.core.handle(this, repoKey, async () => {
      if (event !== 'pullrequest:created' && event !== 'pullrequest:updated') return 'ignored: event';
      const pr = p.pullrequest ?? {};
      let sha = String(pr.source?.commit?.hash ?? '');
      if (!/^[0-9a-f]{12,40}$/.test(sha)) return 'ignored: no sha';
      if (sha.length < 40) {   // webhooks may carry a short hash: resolve it (statuses and replay checks need the full one)
        const l = (await this.findLink(repoKey))!;
        const full = String((await this.call(this.tokenOf(l), 'GET', `/repositories/${repoPath(String(l.ext_id))}/commit/${sha}`).catch(() => ({})))?.hash ?? '');
        if (!/^[0-9a-f]{40}$/.test(full) || !full.startsWith(sha)) return 'ignored: no sha';
        sha = full;
      }
      const src = pr.source?.repository?.uuid, dst = pr.destination?.repository?.uuid;
      return { sha, pr: Number(pr.id) || null, fork: !(typeof src === 'string' && src === dst && dst === repoKey) };   // unknown = untrusted
    });
  }
  report(runId: string, orgId: string) { return this.core.report(this, runId, orgId); }
}

export async function bitbucketRoutes(app: FastifyInstance, db: Db, bb: Bitbucket, orgAccess: OrgAccess) {
  app.post('/orgs/:orgId/projects/:projectId/bitbucket', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    try { return await bb.link(a.orgId, String((req.params as any).projectId), a.userId, req.body); }
    catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  });
  await app.register(async inst => {   // own parser: the signature is checked on the exact raw bytes
    inst.removeAllContentTypeParsers();
    inst.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    inst.post('/bitbucket/webhook', async (req, reply) => {
      const raw = req.body as Buffer;
      // cheap checks before any parsing: a request without a well-formed signature is refused at once
      const sig = req.headers['x-hub-signature'];
      if (!Buffer.isBuffer(raw) || typeof sig !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(sig)) return reply.code(401).send({ error: 'bad_signature' });
      let p: any; try { p = JSON.parse(raw.toString('utf8')); } catch { return reply.code(400).send({ error: 'bad_json' }); }
      if (!Buffer.isBuffer(raw) || !(await bb.verifySignature(p, raw, req.headers['x-hub-signature']))) return reply.code(401).send({ error: 'bad_signature' });
      const delivery = String(req.headers['x-request-uuid'] ?? '');
      if (!/^[A-Za-z0-9-]{1,100}$/.test(delivery)) return reply.code(400).send({ error: 'no_delivery_id' });
      const fresh = await db.query(`INSERT INTO webhook_deliveries (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, ['bb:' + delivery]);
      if (!fresh.rowCount) return reply.code(200).send({ status: 'duplicate ignored' });
      try { return { status: await bb.handle(String(req.headers['x-event-key'] ?? ''), p) }; }
      catch (e: any) {
        await db.query(`DELETE FROM webhook_deliveries WHERE delivery_id = $1`, ['bb:' + delivery]).catch(() => {});
        return reply.code(e instanceof OrgError ? e.status : 500).send({ error: 'could_not_handle', message: e instanceof OrgError ? e.message : undefined });
      }
    });
  });
}
