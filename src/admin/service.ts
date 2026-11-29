/**
 * SCOPE-12: the super-admin area's data and actions.
 * Who is an admin is decided in routes.ts (TP_SUPER_ADMINS + a verified, cookie-based session). Every method here that
 * an admin calls writes one admin_audit row; nothing in the app updates or deletes those rows.
 */
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { UUID, OrgError } from '../orgs/service.js';
import { planSummary, setPlanManually } from '../orgs/plans.js';

const like = (q: string) => '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';
const reasonOf = (v: unknown) => {
  const r = typeof v === 'string' ? v.trim() : '';
  if (r.length < 5 || r.length > 500) throw new OrgError('bad_request', 400, 'Give a reason (5-500 characters). It goes in the audit log.');
  return r;
};
const queryOf = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 200) : '');

export class Admin {
  constructor(private db: Db, private superAdmins: Set<string>) {}

  isSuperAdminEmail(email: string) { return this.superAdmins.has(email.toLowerCase()); }

  async audit(admin: string, action: string, kind: 'user' | 'org' | null, id: string | null, detail: Record<string, unknown> = {}) {
    await this.db.query(`INSERT INTO admin_audit (admin_email, action, target_kind, target_id, detail) VALUES ($1,$2,$3,$4,$5)`, [admin, action, kind, id, JSON.stringify(detail)]);
  }

  async overview() {
    const q = async (sql: string) => (await this.db.query(sql)).rows[0];
    const [users, orgs, runs, queue, feedback, beta] = await Promise.all([
      q(`SELECT count(*)::int total, count(*) FILTER (WHERE created_at > now() - interval '7 days')::int new7d, count(*) FILTER (WHERE suspended_at IS NOT NULL)::int suspended FROM users`),
      q(`SELECT count(*)::int total, count(*) FILTER (WHERE suspended_at IS NOT NULL)::int suspended FROM orgs`),
      q(`SELECT count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS last_day, count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS last_week,
           count(*) FILTER (WHERE status IN ('failed', 'error') AND finished_at > now() - interval '1 day')::int AS failed_day FROM runs`),
      q(`SELECT count(*) FILTER (WHERE status = 'queued')::int queued, count(*) FILTER (WHERE status = 'running')::int running,
           extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'queued'))::int oldest_queued_s FROM runs WHERE status IN ('queued', 'running')`),
      this.db.query(`SELECT at, email, rating, page, message FROM feedback ORDER BY at DESC LIMIT 10`).then(r => r.rows),
      this.db.query(`SELECT code, count(*)::int accounts, max(at) last_used FROM beta_signups GROUP BY code ORDER BY code`).then(r => r.rows),
    ]);
    return { users, orgs, runs, queue, feedback, betaCodes: beta };
  }

  async searchUsers(admin: string, raw: unknown) {
    const q = queryOf(raw);
    const rows = (await this.db.query(`SELECT u.id, u.email, u.created_at, u.email_verified_at IS NOT NULL AS verified, u.suspended_at,
        (SELECT count(*)::int FROM memberships m WHERE m.user_id = u.id) AS orgs,
        (SELECT max(last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen
      FROM users u WHERE ($1 = '' OR u.email ILIKE $2 OR u.id::text = $1) ORDER BY u.created_at DESC LIMIT 50`, [q.toLowerCase(), like(q.toLowerCase())])).rows;
    await this.audit(admin, 'search_users', null, null, { q });
    return { users: rows.map(r => ({ ...r, superAdmin: this.isSuperAdminEmail(r.email) })) };
  }

  async user(admin: string, id: string) {
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    const u = (await this.db.query(`SELECT id, email, created_at, email_verified_at, suspended_at, suspended_reason, suspended_by FROM users WHERE id = $1`, [id])).rows[0];
    if (!u) throw new OrgError('not_found', 404, 'Not found');
    const [orgs, sessions, beta, feedback, runs] = await Promise.all([
      this.db.query(`SELECT o.id, o.name, o.plan, o.suspended_at, m.role, m.created_at AS joined FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY m.created_at`, [id]),
      this.db.query(`SELECT count(*)::int active, max(last_seen_at) last_seen FROM sessions WHERE user_id = $1 AND expires_at > now()`, [id]),
      this.db.query(`SELECT code, at FROM beta_signups WHERE user_id = $1`, [id]),
      this.db.query(`SELECT at, rating, page, message FROM feedback WHERE user_id = $1 ORDER BY at DESC LIMIT 20`, [id]),
      this.db.query(`SELECT r.id, r.org_id, o.name AS org_name, r.kind, r.status, r.target_url, r.created_at FROM runs r JOIN orgs o ON o.id = r.org_id
        WHERE r.created_by_user = $1 ORDER BY r.created_at DESC LIMIT 20`, [id]),
    ]);
    await this.audit(admin, 'view_user', 'user', id);
    return { user: { ...u, superAdmin: this.isSuperAdminEmail(u.email) }, orgs: orgs.rows, sessions: sessions.rows[0], betaCode: beta.rows[0] ?? null,
      feedback: feedback.rows, runs: runs.rows };
  }

  async searchOrgs(admin: string, raw: unknown) {
    const q = queryOf(raw);
    const rows = (await this.db.query(`SELECT o.id, o.name, o.plan, o.created_at, o.suspended_at,
        (SELECT count(*)::int FROM memberships m WHERE m.org_id = o.id) AS members,
        (SELECT count(*)::int FROM runs r WHERE r.org_id = o.id AND r.created_at > now() - interval '30 days') AS runs30d
      FROM orgs o WHERE ($1 = '' OR o.name ILIKE $2 OR o.id::text = $1) ORDER BY o.created_at DESC LIMIT 50`, [q, like(q)])).rows;
    await this.audit(admin, 'search_orgs', null, null, { q });
    return { orgs: rows };
  }

  async org(admin: string, id: string) {
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    const o = (await this.db.query(`SELECT id, name, plan, created_at, suspended_at, suspended_reason, suspended_by FROM orgs WHERE id = $1`, [id])).rows[0];
    if (!o) throw new OrgError('not_found', 404, 'Not found');
    const [members, projects, runs, plan] = await Promise.all([
      this.db.query(`SELECT u.id, u.email, m.role, m.created_at AS joined, u.suspended_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY m.created_at`, [id]),
      this.db.query(`SELECT count(*)::int n FROM projects WHERE org_id = $1`, [id]),
      this.db.query(`SELECT id, kind, status, target_url, created_at, finished_at FROM runs WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
      planSummary(this.db, id, true),
    ]);
    await this.audit(admin, 'view_org', 'org', id);
    return { org: o, members: members.rows, projects: projects.rows[0].n, runs: runs.rows, plan };
  }

  async setUserSuspended(admin: string, id: string, suspend: boolean, rawReason: unknown) {
    const reason = reasonOf(rawReason);
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    return withTx(this.db, async tx => {
      const u = (await tx.query(`SELECT email, suspended_at FROM users WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!u) throw new OrgError('not_found', 404, 'Not found');
      if (suspend && this.isSuperAdminEmail(u.email)) throw new OrgError('forbidden', 403, 'A super admin can\'t be suspended. Remove them from TP_SUPER_ADMINS first.');
      if (suspend) {
        await tx.query(`UPDATE users SET suspended_at = now(), suspended_reason = $2, suspended_by = $3 WHERE id = $1`, [id, reason, admin]);
        await tx.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);   // logged out everywhere, now
      } else {
        await tx.query(`UPDATE users SET suspended_at = NULL, suspended_reason = NULL, suspended_by = NULL WHERE id = $1`, [id]);
      }
      await tx.query(`INSERT INTO admin_audit (admin_email, action, target_kind, target_id, detail) VALUES ($1,$2,'user',$3,$4)`,
        [admin, suspend ? 'suspend_user' : 'unsuspend_user', id, JSON.stringify({ reason, email: u.email, wasSuspended: !!u.suspended_at })]);
      return { suspended: suspend };
    });
  }

  async setOrgSuspended(admin: string, id: string, suspend: boolean, rawReason: unknown) {
    const reason = reasonOf(rawReason);
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    return withTx(this.db, async tx => {
      const o = (await tx.query(`SELECT name, suspended_at FROM orgs WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!o) throw new OrgError('not_found', 404, 'Not found');
      let cancelled = 0;
      if (suspend) {
        await tx.query(`UPDATE orgs SET suspended_at = now(), suspended_reason = $2, suspended_by = $3 WHERE id = $1`, [id, reason, admin]);
        cancelled = (await tx.query(`UPDATE runs SET status = 'cancelled', finished_at = now(), secrets_enc = NULL, error = 'The organisation was suspended.'
          WHERE org_id = $1 AND status = 'queued'`, [id])).rowCount ?? 0;
        await tx.query(`UPDATE runs SET cancel_requested = true WHERE org_id = $1 AND status = 'running'`, [id]);   // workers stop them at the next heartbeat
      } else {
        await tx.query(`UPDATE orgs SET suspended_at = NULL, suspended_reason = NULL, suspended_by = NULL WHERE id = $1`, [id]);
      }
      await tx.query(`INSERT INTO admin_audit (admin_email, action, target_kind, target_id, detail) VALUES ($1,$2,'org',$3,$4)`,
        [admin, suspend ? 'suspend_org' : 'unsuspend_org', id, JSON.stringify({ reason, name: o.name, cancelledRuns: cancelled, wasSuspended: !!o.suspended_at })]);
      return { suspended: suspend, cancelledRuns: cancelled };
    });
  }

  async setPlan(admin: string, id: string, plan: unknown, rawReason: unknown) {
    const reason = reasonOf(rawReason);
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    let r;
    try { r = await setPlanManually(this.db as any, id, String(plan ?? ''), admin.slice(0, 60), reason); }
    catch (e: any) { throw new OrgError(/not found/.test(e.message) ? 'not_found' : 'bad_request', /not found/.test(e.message) ? 404 : 400, e.message); }
    await this.audit(admin, 'set_plan', 'org', id, { reason, from: r.from, to: r.to, changed: r.changed });
    return r;
  }

  async auditLog(beforeId: unknown) {
    const before = Number(beforeId);
    const rows = (await this.db.query(`SELECT id, at, admin_email, action, target_kind, target_id, detail FROM admin_audit
      WHERE ($1::bigint IS NULL OR id < $1) ORDER BY id DESC LIMIT 100`, [Number.isSafeInteger(before) && before > 0 ? before : null])).rows;
    return { entries: rows };
  }
}
