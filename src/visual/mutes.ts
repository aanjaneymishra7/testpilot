/**
 * Phase 10 step 5: ignore / mute rules for a project.
 *   finding    = this exact finding (type + page + message, numbers normalised)
 *   page       = this type of finding on this page
 *   everywhere = this type of finding on every page
 * A reason is required; an expiry date is optional (max 1 year). Creating and deleting rules is written to mute_audit.
 * Muted findings are still stored and shown ("Muted (n)") but don't make a run fail and don't count for the verdict.
 */
import { createHash } from 'node:crypto';
import type { Db } from '../db/db.js';
import { OrgError, UUID } from '../orgs/service.js';

export const MUTE_LIMITS = { perProject: 200, reasonMin: 3, reasonMax: 300, maxDays: 366 };
export interface MuteRule { id: string; scope: 'finding' | 'page' | 'everywhere'; type: string; path: string | null; fingerprint: string | null; reason: string; expires_at: string | null; created_at: string; }
type F = { type: string; url?: string | null; message: string };

export const pathOf = (u?: string | null) => { try { const x = new URL(String(u ?? '')); return x.pathname + x.search; } catch { return ''; } };
/** Same finding across runs: numbers, sizes and ids in the message vary, so they're normalised. */
export const fingerprint = (f: F) => createHash('sha256').update(`${f.type}|${pathOf(f.url)}|${String(f.message).replace(/\d+(\.\d+)?/g, '#').replace(/\s+/g, ' ').trim()}`).digest('hex').slice(0, 32);
export function matches(r: Pick<MuteRule, 'scope' | 'type' | 'path' | 'fingerprint' | 'expires_at'>, f: F, now = new Date()) {
  if (r.expires_at && new Date(r.expires_at) <= now) return false;
  if (r.type !== f.type) return false;
  if (r.scope === 'everywhere') return true;
  if (r.scope === 'page') return r.path === pathOf(f.url);
  return r.fingerprint === fingerprint(f);
}

export class Mutes {
  constructor(private db: Db) {}
  private async project(orgId: string, pid: string) {
    if (!UUID.test(pid) || !(await this.db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [pid, orgId])).rows[0]) throw new OrgError('not_found', 404, 'not found');
  }
  async list(orgId: string, pid: string): Promise<MuteRule[]> {
    await this.project(orgId, pid);
    return (await this.db.query(`SELECT id, scope, type, path, fingerprint, reason, expires_at, created_at FROM mute_rules WHERE project_id = $1 AND org_id = $2 ORDER BY created_at DESC`, [pid, orgId])).rows;
  }
  async active(orgId: string, pid: string, now = new Date()): Promise<MuteRule[]> {
    return (await this.db.query(`SELECT id, scope, type, path, fingerprint, reason, expires_at, created_at FROM mute_rules WHERE project_id = $1 AND org_id = $2 AND (expires_at IS NULL OR expires_at > $3)`, [pid, orgId, now])).rows;
  }
  async create(orgId: string, pid: string, userId: string, b: any, now = new Date()) {
    await this.project(orgId, pid);
    const scope = b?.scope; if (!['finding', 'page', 'everywhere'].includes(scope)) throw new OrgError('bad_request', 400, 'scope must be finding, page or everywhere');
    const f = b?.finding ?? {};
    if (typeof f.type !== 'string' || !/^[a-z0-9-]{1,50}$/.test(f.type) || typeof f.message !== 'string' || f.message.length > 4000 || (f.url != null && (typeof f.url !== 'string' || f.url.length > 2000)))
      throw new OrgError('bad_request', 400, 'finding must have type, message and url');
    const reason = typeof b?.reason === 'string' ? b.reason.trim() : '';
    if (reason.length < MUTE_LIMITS.reasonMin || reason.length > MUTE_LIMITS.reasonMax || /[\u0000-\u001f]/.test(reason)) throw new OrgError('bad_request', 400, `Give a reason (${MUTE_LIMITS.reasonMin}-${MUTE_LIMITS.reasonMax} characters).`);
    let expires: Date | null = null;
    if (b?.expiresAt != null && b.expiresAt !== '') {
      expires = new Date(b.expiresAt);
      if (isNaN(+expires) || expires <= now || +expires - +now > MUTE_LIMITS.maxDays * 86_400_000) throw new OrgError('bad_request', 400, 'The expiry date must be in the future and within a year.');
    }
    const rule = { scope, type: f.type, path: scope === 'everywhere' ? null : pathOf(f.url), fingerprint: scope === 'finding' ? fingerprint(f) : null, reason, expires_at: expires };
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2 FOR UPDATE`, [pid, orgId]);
      if ((await c.query(`SELECT count(*)::int n FROM mute_rules WHERE project_id = $1`, [pid])).rows[0].n >= MUTE_LIMITS.perProject) throw new OrgError('too_many', 400, `At most ${MUTE_LIMITS.perProject} mute rules per project.`);
      const r = (await c.query(`INSERT INTO mute_rules (org_id, project_id, scope, type, path, fingerprint, reason, expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, scope, type, path, fingerprint, reason, expires_at, created_at`,
        [orgId, pid, rule.scope, rule.type, rule.path, rule.fingerprint, rule.reason, rule.expires_at, userId])).rows[0] as MuteRule;
      await c.query(`INSERT INTO mute_audit (org_id, project_id, rule_id, action, rule, by_user) VALUES ($1,$2,$3,'created',$4,$5)`, [orgId, pid, r.id, r, userId]);
      // existing findings of THIS project's runs are marked too (their stored status/verdict are not changed)
      const rows = (await c.query(`SELECT f.id, f.type, f.url, f.message FROM findings f JOIN runs ru ON ru.id = f.run_id WHERE ru.project_id = $1 AND f.org_id = $2 AND f.type = $3 AND f.muted_by IS NULL LIMIT 20000`, [pid, orgId, r.type])).rows;
      const ids = rows.filter(x => matches(r, x, now)).map(x => x.id);
      if (ids.length) await c.query(`UPDATE findings SET muted_by = $1, muted_retro = true WHERE id = ANY($2) AND org_id = $3`, [r.id, ids, orgId]);
      await c.query('COMMIT');
      return { ...r, marked: ids.length };
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  async remove(orgId: string, pid: string, userId: string, id: string) {
    await this.project(orgId, pid); if (!UUID.test(id)) return false;
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const r = (await c.query(`DELETE FROM mute_rules WHERE id = $1 AND project_id = $2 AND org_id = $3 RETURNING id, scope, type, path, fingerprint, reason, expires_at, created_at`, [id, pid, orgId])).rows[0];
      if (r) { await c.query(`INSERT INTO mute_audit (org_id, project_id, rule_id, action, rule, by_user) VALUES ($1,$2,$3,'deleted',$4,$5)`, [orgId, pid, id, r, userId]);
        await c.query(`UPDATE findings SET muted_by = NULL, muted_retro = false WHERE muted_by = $1 AND org_id = $2`, [id, orgId]); }
      await c.query('COMMIT'); return !!r;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  async audit(orgId: string, pid: string) {
    await this.project(orgId, pid);
    return (await this.db.query(`SELECT a.action, a.rule, a.at, u.email AS by FROM mute_audit a LEFT JOIN users u ON u.id = a.by_user WHERE a.project_id = $1 AND a.org_id = $2 ORDER BY a.at DESC, a.id DESC LIMIT 200`, [pid, orgId])).rows;
  }
}

import type { FastifyInstance } from 'fastify';
import type { OrgAccess } from '../orgs/routes.js';
export async function muteRoutes(app: FastifyInstance, db: Db, orgAccess: OrgAccess) {
  const m = new Mutes(db);
  const wrap = (fn: (a: { orgId: string; userId: string }, req: any, reply: any) => Promise<unknown>) => async (req: any, reply: any) => {
    const a = await orgAccess(req, reply); if (!a) return;
    try { return await fn(a, req, reply); } catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  };
  // creating/removing rules changes what makes a run fail: owners only (members can still see them)
  const wrapOwner = (fn: (a: { orgId: string; userId: string }, req: any, reply: any) => Promise<unknown>) => async (req: any, reply: any) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    try { return await fn(a, req, reply); } catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  };
  app.get('/orgs/:orgId/projects/:pid/mutes', wrap(async (a, req) => ({ rules: await m.list(a.orgId, String(req.params.pid)) })));
  app.get('/orgs/:orgId/projects/:pid/mutes/audit', wrap(async (a, req) => ({ events: await m.audit(a.orgId, String(req.params.pid)) })));
  app.post('/orgs/:orgId/projects/:pid/mutes', { bodyLimit: 8 * 1024 }, wrapOwner(async (a, req) => m.create(a.orgId, String(req.params.pid), a.userId, req.body)));
  app.delete('/orgs/:orgId/projects/:pid/mutes/:id', wrapOwner(async (a, req, reply) => (await m.remove(a.orgId, String(req.params.pid), a.userId, String(req.params.id))) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' })));
}
