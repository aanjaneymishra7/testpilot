/**
 * SCOPE-12/14: the super-admin area's data and actions.
 * Who is an admin is decided in routes.ts (a separate admin account and session, see auth.ts). Every method here that
 * an admin calls writes one admin_audit row; nothing in the app updates or deletes those rows.
 */
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { UUID, OrgError } from '../orgs/service.js';
import { planSummary, setPlanManually } from '../orgs/plans.js';
import { randomInt } from 'node:crypto';
import type { Accounts } from '../accounts/service.js';
import type { Orgs } from '../orgs/service.js';

const like = (q: string) => '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';
const reasonOf = (v: unknown) => {
  const r = typeof v === 'string' ? v.trim() : '';
  if (r.length < 5 || r.length > 500) throw new OrgError('bad_request', 400, 'Give a reason (5-500 characters). It goes in the audit log.');
  return r;
};
const queryOf = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
const CODE_RE = /^[A-Z0-9-]{6,64}$/;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O or 1/I: easy to read out or type
const randomCode = () => 'TP-' + [0, 1].map(() => Array.from({ length: 4 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('')).join('-');
const codeOf = (v: unknown) => {
  const c = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!CODE_RE.test(c)) throw new OrgError('bad_request', 400, 'An invite code is 6-64 letters, digits or dashes.');
  return c;
};

export class Admin {
  /** envCodes: TP_BETA_CODES (listed read-only next to the codes made here). */
  constructor(private db: Db, private accounts: Accounts, private orgs: Orgs, private envCodes: Map<string, number | null> = new Map()) {}

  async audit(admin: string, action: string, kind: 'user' | 'org' | 'run' | 'admin' | null, id: string | null, detail: Record<string, unknown> = {}) {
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
    return { user: u, orgs: orgs.rows, sessions: sessions.rows[0], betaCode: beta.rows[0] ?? null,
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
      this.db.query(`SELECT p.id, p.name, p.config->>'url' AS url, p.created_at,
          (SELECT max(r.created_at) FROM runs r WHERE r.project_id = p.id) AS last_run
        FROM projects p WHERE p.org_id = $1 ORDER BY p.created_at DESC LIMIT 200`, [id]),
      this.db.query(`SELECT id, kind, status, target_url, created_at, finished_at FROM runs WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
      planSummary(this.db, id, true),
    ]);
    await this.audit(admin, 'view_org', 'org', id);
    return { org: o, members: members.rows, projects: projects.rows, runs: runs.rows, plan };
  }

  async setUserSuspended(admin: string, id: string, suspend: boolean, rawReason: unknown) {
    const reason = reasonOf(rawReason);
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    return withTx(this.db, async tx => {
      const u = (await tx.query(`SELECT email, suspended_at FROM users WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!u) throw new OrgError('not_found', 404, 'Not found');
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

  // ---------- SCOPE-14: every user, account controls, all activity ----------
  async listUsers(admin: string, f: Record<string, unknown>) {
    const q = queryOf(f.q).toLowerCase();
    const status = ['confirmed', 'unconfirmed', 'suspended'].includes(String(f.status)) ? String(f.status) : 'all';
    const sort = String(f.sort) === 'last_seen' ? 'last_seen DESC NULLS LAST, u.created_at DESC' : String(f.sort) === 'email' ? 'u.email ASC' : 'u.created_at DESC';
    const page = Math.min(Math.max(Number.parseInt(String(f.page ?? '1'), 10) || 1, 1), 10_000);
    const where = `($1 = '' OR u.email ILIKE $2 OR u.id::text = $1)
      AND ($3 = 'all' OR ($3 = 'confirmed' AND u.email_verified_at IS NOT NULL) OR ($3 = 'unconfirmed' AND u.email_verified_at IS NULL) OR ($3 = 'suspended' AND u.suspended_at IS NOT NULL))`;
    const args = [q, like(q), status];
    const [total, rows] = await Promise.all([
      this.db.query(`SELECT count(*)::int n FROM users u WHERE ${where}`, args).then(r => r.rows[0].n as number),
      this.db.query(`SELECT u.id, u.email, u.created_at, u.email_verified_at IS NOT NULL AS verified, u.suspended_at,
          (SELECT max(last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen,
          (SELECT count(*)::int FROM memberships m WHERE m.user_id = u.id) AS orgs,
          (SELECT coalesce(array_agg(DISTINCT o.plan ORDER BY o.plan), '{}') FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = u.id) AS plans
        FROM users u WHERE ${where} ORDER BY ${sort} LIMIT 50 OFFSET $4`, [...args, (page - 1) * 50]).then(r => r.rows),
    ]);
    await this.audit(admin, 'list_users', null, null, { q, status, page });
    return { users: rows, total, page, pageSize: 50 };
  }

  /** Every user as CSV. Cells that a spreadsheet would run as a formula are prefixed with ' (CSV injection). */
  async usersCsv(admin: string) {
    const rows = (await this.db.query(`SELECT u.id, u.email, u.created_at, u.email_verified_at, u.suspended_at,
        (SELECT max(last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen,
        (SELECT string_agg(o.name || ' (' || m.role || ', ' || o.plan || ')', '; ' ORDER BY o.name) FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = u.id) AS orgs
      FROM users u ORDER BY u.created_at`)).rows;
    const cell = (v: unknown) => {
      let t = v instanceof Date ? v.toISOString() : v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
      return /[",\r\n']/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    };
    const head = ['id', 'email', 'joined', 'email_confirmed', 'suspended', 'last_seen', 'organisations'];
    const lines = [head.join(','), ...rows.map(r => [r.id, r.email, r.created_at, r.email_verified_at, r.suspended_at, r.last_seen, r.orgs].map(cell).join(','))];
    await this.audit(admin, 'export_users', null, null, { rows: rows.length });
    return lines.join('\r\n') + '\r\n';
  }

  private async userEmail(id: string): Promise<string> {
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    const u = (await this.db.query(`SELECT email FROM users WHERE id = $1`, [id])).rows[0];
    if (!u) throw new OrgError('not_found', 404, 'Not found');
    return u.email;
  }

  async logoutUser(admin: string, id: string, rawReason: unknown) {
    const reason = reasonOf(rawReason), email = await this.userEmail(id);
    const n = (await this.db.query(`DELETE FROM sessions WHERE user_id = $1`, [id])).rowCount ?? 0;
    await this.audit(admin, 'logout_user', 'user', id, { reason, email, sessions: n });
    return { sessionsEnded: n };
  }

  async sendPasswordReset(admin: string, id: string, rawReason: unknown) {
    const reason = reasonOf(rawReason); await this.userEmail(id);
    const email = await this.accounts.sendResetLink(id);
    if (!email) throw new OrgError('not_found', 404, 'Not found');
    await this.audit(admin, 'send_password_reset', 'user', id, { reason, email });
    return { sentTo: email };
  }

  async confirmEmail(admin: string, id: string, rawReason: unknown) {
    const reason = reasonOf(rawReason), email = await this.userEmail(id);
    const r = await this.db.query(`UPDATE users SET email_verified_at = now() WHERE id = $1 AND email_verified_at IS NULL RETURNING id`, [id]);
    await this.audit(admin, 'confirm_email', 'user', id, { reason, email, changed: !!r.rows[0] });
    return { confirmed: true, changed: !!r.rows[0] };
  }

  async setMemberRole(admin: string, orgId: string, userId: string, role: unknown, rawReason: unknown) {
    const reason = reasonOf(rawReason);
    if (!UUID.test(orgId)) throw new OrgError('not_found', 404, 'Not found');
    const email = await this.userEmail(userId);
    await this.orgs.changeRole(orgId, userId, role);   // owner/member only; an org keeps at least one owner (same lock as the app)
    await this.audit(admin, 'change_role', 'org', orgId, { reason, user: userId, email, role });
    return { role };
  }

  async deleteUser(admin: string, id: string, confirm: unknown, rawReason: unknown) {
    const reason = reasonOf(rawReason), email = await this.userEmail(id);
    if (typeof confirm !== 'string' || confirm.trim().toLowerCase() !== email) throw new OrgError('confirm_email', 400, 'Type the user\'s email exactly to confirm.');
    return withTx(this.db, async tx => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [id]);   // same lock as self-deletion
      const orgs = (await tx.query(`SELECT o.id, o.name, m.role,
          (SELECT count(*)::int FROM memberships x WHERE x.org_id = o.id) AS members,
          (SELECT count(*)::int FROM memberships x WHERE x.org_id = o.id AND x.role = 'owner') AS owners
        FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 FOR UPDATE OF o`, [id])).rows;
      const blocked = orgs.filter(o => o.role === 'owner' && o.owners === 1 && o.members > 1);
      if (blocked.length) throw new OrgError('last_owner', 409, `They are the only owner of ${blocked.map(o => `"${o.name}"`).join(', ')}, which has other members. Make someone else owner first.`);
      const alone = orgs.filter(o => o.members === 1);
      if (alone.length) await tx.query(`DELETE FROM orgs WHERE id = ANY($1::uuid[])`, [alone.map(o => o.id)]);
      await tx.query(`DELETE FROM users WHERE id = $1`, [id]);
      await tx.query(`INSERT INTO admin_audit (admin_email, action, target_kind, target_id, detail) VALUES ($1, 'delete_user', 'user', $2, $3)`,
        [admin, id, JSON.stringify({ reason, email, deletedOrgs: alone.map(o => o.name) })]);
      return { deleted: email, deletedOrgs: alone.map(o => o.name as string) };
    });
  }

  async deleteOrg(admin: string, id: string, confirm: unknown, rawReason: unknown) {
    const reason = reasonOf(rawReason);
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    return withTx(this.db, async tx => {
      const o = (await tx.query(`SELECT name FROM orgs WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!o) throw new OrgError('not_found', 404, 'Not found');
      if (confirm !== o.name) throw new OrgError('confirm_name', 400, 'Type the organisation name exactly to confirm.');
      const runs = (await tx.query(`SELECT count(*)::int n FROM runs WHERE org_id = $1`, [id])).rows[0].n;
      await tx.query(`DELETE FROM orgs WHERE id = $1`, [id]);   // projects, runs, keys, domains, memberships cascade
      await tx.query(`INSERT INTO admin_audit (admin_email, action, target_kind, target_id, detail) VALUES ($1, 'delete_org', 'org', $2, $3)`,
        [admin, id, JSON.stringify({ reason, name: o.name, runs })]);
      return { deleted: o.name as string };
    });
  }

  /** Every run across every organisation, newest first, 50 at a time (cursor = the last run's id). */
  async runs(admin: string, f: Record<string, unknown>) {
    const status = ['queued', 'running', 'passed', 'failed', 'error', 'cancelled'].includes(String(f.status)) ? String(f.status) : '';
    const kind = ['web', 'api'].includes(String(f.kind)) ? String(f.kind) : '';
    const q = queryOf(f.q);
    const org = typeof f.org === 'string' && UUID.test(f.org) ? f.org : null;
    const before = typeof f.before === 'string' && UUID.test(f.before) ? f.before : null;
    const rows = (await this.db.query(`SELECT r.id, r.org_id, o.name AS org_name, r.kind, r.status, r.verdict, r.target_url, r.created_at, r.finished_at,
        u.email AS started_by, p.name AS project_name,
        (SELECT count(*)::int FROM findings f WHERE f.run_id = r.id) AS issues
      FROM runs r JOIN orgs o ON o.id = r.org_id LEFT JOIN users u ON u.id = r.created_by_user LEFT JOIN projects p ON p.id = r.project_id
      WHERE ($1 = '' OR r.status = $1) AND ($2 = '' OR r.kind = $2) AND ($3 = '' OR o.name ILIKE $4 OR r.target_url ILIKE $4)
        AND ($5::uuid IS NULL OR r.org_id = $5)
        AND ($6::uuid IS NULL OR (r.created_at, r.id) < (SELECT created_at, id FROM runs WHERE id = $6))
      ORDER BY r.created_at DESC, r.id DESC LIMIT 50`, [status, kind, q, like(q), org, before])).rows;
    await this.audit(admin, 'list_runs', null, null, { status, kind, q, org });
    return { runs: rows, next: rows.length === 50 ? rows[49].id : null };
  }

  async run(admin: string, id: string) {
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    const r = (await this.db.query(`SELECT r.id, r.org_id, o.name AS org_name, r.kind, r.status, r.verdict, r.target_url, r.summary, r.error, r.skipped,
        r.created_at, r.started_at, r.finished_at, r.attempts, u.email AS started_by, r.created_by_key IS NOT NULL AS via_api_key, p.id AS project_id, p.name AS project_name
      FROM runs r JOIN orgs o ON o.id = r.org_id LEFT JOIN users u ON u.id = r.created_by_user LEFT JOIN projects p ON p.id = r.project_id WHERE r.id = $1`, [id])).rows[0];
    if (!r) throw new OrgError('not_found', 404, 'Not found');
    const findings = (await this.db.query(`SELECT severity, type, url, message FROM findings WHERE run_id = $1
      ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 WHEN 'minor' THEN 2 ELSE 3 END, id LIMIT 200`, [id])).rows;
    await this.audit(admin, 'view_run', 'run', id, { org: r.org_name });
    return { run: r, findings };
  }

  // ---------- SCOPE-13: invite codes ----------
  async inviteCodes() {
    const used = new Map<string, { accounts: number; last_used: string | null }>((await this.db.query(
      `SELECT code, count(*)::int accounts, max(at) last_used FROM beta_signups GROUP BY code`)).rows.map(r => [r.code, { accounts: r.accounts, last_used: r.last_used }]));
    const made = (await this.db.query(`SELECT code, note, max_uses, created_by, created_at, disabled_at FROM invite_codes ORDER BY created_at DESC LIMIT 1000`)).rows;
    const codes = [
      ...made.map(r => ({ code: r.code, source: 'admin', note: r.note, maxUses: r.max_uses, createdBy: r.created_by, createdAt: r.created_at, active: !r.disabled_at, ...(used.get(r.code) ?? { accounts: 0, last_used: null }) })),
      ...[...this.envCodes].map(([code, max]) => ({ code, source: 'settings', note: null, maxUses: max, createdBy: null, createdAt: null, active: true, ...(used.get(code) ?? { accounts: 0, last_used: null }) })),
    ];
    return { inviteOnly: this.envCodes.size > 0 || made.some(r => !r.disabled_at), codes };
  }

  async createInviteCode(admin: string, body: Record<string, unknown>) {
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (note.length < 1 || note.length > 200) throw new OrgError('bad_request', 400, 'Say who the code is for (1-200 characters).');
    const rawMax = body.maxUses;
    let maxUses: number | null = null;
    if (rawMax !== undefined && rawMax !== null && rawMax !== '') {
      const n = typeof rawMax === 'number' ? rawMax : typeof rawMax === 'string' && /^[0-9]{1,6}$/.test(rawMax.trim()) ? Number(rawMax.trim()) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 100000) throw new OrgError('bad_request', 400, 'The account limit is a whole number from 1 to 100000, or leave it empty for no limit.');
      maxUses = n;
    }
    const custom = typeof body.code === 'string' && body.code.trim() !== '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = custom ? codeOf(body.code) : randomCode();
      if (this.envCodes.has(code)) { if (custom) throw new OrgError('conflict', 409, 'That code is already set in the server settings (TP_BETA_CODES).'); continue; }
      const r = await this.db.query(`INSERT INTO invite_codes (code, note, max_uses, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING RETURNING code`, [code, note, maxUses, admin]);
      if (r.rows[0]) { await this.audit(admin, 'create_invite_code', null, null, { code, note, maxUses }); return { code, note, maxUses }; }
      if (custom) throw new OrgError('conflict', 409, 'That code already exists. Pick another one.');
    }
    throw new OrgError('conflict', 409, 'Could not make a unique code. Try again.');
  }

  async setInviteCodeActive(admin: string, rawCode: unknown, active: boolean) {
    const code = codeOf(rawCode);
    const r = await this.db.query(`UPDATE invite_codes SET disabled_at = ${active ? 'NULL' : 'now()'} WHERE code = $1 RETURNING code`, [code]);
    if (!r.rows[0]) throw new OrgError('not_found', 404, this.envCodes.has(code) ? 'That code comes from the server settings (TP_BETA_CODES); change it there.' : 'No such invite code.');
    await this.audit(admin, active ? 'enable_invite_code' : 'disable_invite_code', null, null, { code });
    return { code, active };
  }

  async auditLog(beforeId: unknown) {
    const before = Number(beforeId);
    const rows = (await this.db.query(`SELECT id, at, admin_email, action, target_kind, target_id, detail FROM admin_audit
      WHERE ($1::bigint IS NULL OR id < $1) ORDER BY id DESC LIMIT 100`, [Number.isSafeInteger(before) && before > 0 ? before : null])).rows;
    return { entries: rows };
  }
}
