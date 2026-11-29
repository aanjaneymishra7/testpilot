/**
 * Organisations, members, invites, roles.
 *  - owner: everything (invite, remove, change roles, delete the org; later: keys, domains)
 *  - member: use the org (runs, results), see members, leave
 *  - An org always keeps at least one owner (checked under a row lock, so concurrent demotions can't race past it).
 *  - Invites go to an email address; only a logged-in user with THAT email can accept (a forwarded link is useless to others).
 *    Invite tokens: random, stored hashed, single-use, 7 days.
 */
import type { Db, Tx } from '../db/db.js';
import { withTx } from '../db/db.js';
import { newToken, sha256, normalizeEmail } from '../accounts/crypto.js';
import type { Mailer } from '../accounts/mailer.js';
import { take } from '../platform/ratelimit.js';

export type Role = 'owner' | 'member';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export class OrgError extends Error { constructor(public code: string, public status: number, message: string) { super(message); } }

const MAX_ORGS_CREATED_PER_USER = 10;
const MAX_PENDING_INVITES = 50;
const MAX_INVITES_PER_DAY = 100;
const MAX_MEMBERS = 500;
const INVITES_PER_SENDER_PER_DAY = 20;     // across all orgs: our mail can't be used to spam
const INVITES_PER_RECIPIENT_PER_DAY = 3;   // nobody gets flooded with invites

export class Orgs {
  private pending = new Set<Promise<unknown>>();
  constructor(private db: Db, private mailer: Mailer, private o: { appUrl: string; now?: () => Date }) {}
  private now() { return this.o.now?.() ?? new Date(); }
  async flush() { while (this.pending.size) await Promise.allSettled([...this.pending]); }
  private mail(to: string, subject: string, text: string) {
    const p = this.mailer.send({ to, subject, text }).catch(e => console.error(`[testpilot] could not send "${subject}": ${e?.message ?? e}`));
    this.pending.add(p); p.finally(() => this.pending.delete(p));
  }

  /** The caller's role in the org, or null (also for malformed ids): callers turn null into 404. */
  /** Role plus whether the org is suspended (SCOPE-12). */
  async access(userId: string, orgId: string): Promise<{ role: Role; suspended: boolean } | null> {
    if (!UUID.test(orgId)) return null;
    const r = (await this.db.query(`SELECT m.role, o.suspended_at FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.org_id = $1 AND m.user_id = $2`, [orgId, userId])).rows[0];
    return r ? { role: r.role, suspended: !!r.suspended_at } : null;
  }

  async role(userId: string, orgId: string): Promise<Role | null> {
    if (!UUID.test(orgId)) return null;
    return (await this.db.query(`SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, userId])).rows[0]?.role ?? null;
  }

  async create(userId: string, name: unknown) {
    const n = cleanName(name);
    return withTx(this.db, async tx => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [userId]); // count + insert atomically per user
      const c = (await tx.query(`SELECT count(*)::int n FROM memberships WHERE user_id = $1 AND role = 'owner'`, [userId])).rows[0].n;
      if (c >= MAX_ORGS_CREATED_PER_USER) throw new OrgError('too_many_orgs', 429, `You can own at most ${MAX_ORGS_CREATED_PER_USER} organisations`);
      const org = (await tx.query(`INSERT INTO orgs (name) VALUES ($1) RETURNING id, name, created_at`, [n])).rows[0];
      await tx.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [org.id, userId]);
      return { id: org.id as string, name: org.name as string, role: 'owner' as Role };
    });
  }

  async listMine(userId: string) {
    return (await this.db.query(`SELECT o.id, o.name, m.role FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.created_at`, [userId])).rows;
  }

  async get(orgId: string) { return (await this.db.query(`SELECT id, name, created_at FROM orgs WHERE id = $1`, [orgId])).rows[0]; }

  async rename(orgId: string, name: unknown) { await this.db.query(`UPDATE orgs SET name = $2 WHERE id = $1`, [orgId, cleanName(name)]); }

  async members(orgId: string) {
    return (await this.db.query(`SELECT u.id, u.email, m.role, m.created_at AS joined_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY m.created_at`, [orgId])).rows;
  }

  // ---------- invites ----------
  async invite(orgId: string, byUser: string, rawEmail: unknown, role: unknown) {
    const email = normalizeEmail(rawEmail);
    if (!email) throw new OrgError('invalid_email', 400, 'Enter a valid email address');
    if (role !== 'owner' && role !== 'member') throw new OrgError('invalid_role', 400, 'Role must be owner or member');
    const t = newToken();
    const now = this.now();
    if (!(await take(this.db, 'invite_sender', byUser, INVITES_PER_SENDER_PER_DAY, 86_400_000, now))) throw new OrgError('too_many_invites', 429, `You can send at most ${INVITES_PER_SENDER_PER_DAY} invites per day`);
    if (!(await take(this.db, 'invite_recipient', email, INVITES_PER_RECIPIENT_PER_DAY, 86_400_000, now))) throw new OrgError('too_many_invites', 429, 'That address has received too many invites today. Try again tomorrow.');
    const org = await withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM orgs WHERE id = $1 FOR UPDATE`, [orgId]); // serialise invites per org (limits are exact)
      if ((await tx.query(`SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2`, [orgId, email])).rows[0])
        throw new OrgError('already_member', 409, 'That person is already a member');
      await tx.query(`DELETE FROM invites WHERE org_id = $1 AND email = $2 AND accepted_at IS NULL`, [orgId, email]); // newest invite replaces older ones
      const pending = (await tx.query(`SELECT count(*)::int n FROM invites WHERE org_id = $1 AND accepted_at IS NULL AND expires_at > $2`, [orgId, now])).rows[0].n;
      if (pending >= MAX_PENDING_INVITES) throw new OrgError('too_many_invites', 429, `At most ${MAX_PENDING_INVITES} pending invites`);
      const today = (await tx.query(`SELECT count(*)::int n FROM invites WHERE org_id = $1 AND created_at > $2`, [orgId, new Date(now.getTime() - 86_400_000)])).rows[0].n;
      if (today >= MAX_INVITES_PER_DAY) throw new OrgError('too_many_invites', 429, `At most ${MAX_INVITES_PER_DAY} invites per day`);
      const inv = (await tx.query(`INSERT INTO invites (org_id, email, role, token_hash, invited_by, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [orgId, email, role, t.hash, byUser, new Date(now.getTime() + 7 * 86_400_000), now])).rows[0];
      const by = (await tx.query(`SELECT email FROM users WHERE id = $1`, [byUser])).rows[0];
      return { inviteId: inv.id as string, inviter: by.email as string };
    });
    // No customer-chosen text (like the org name) in emails sent from our domain: it could be used for phishing.
    // The org name is shown in the app after the person signs in. The inviter's address is a verified account.
    this.mail(email, 'You were invited to TestPilot',
      `${org.inviter} invited you to join their organisation on TestPilot as ${role}.\n\nAccept (link valid 7 days): ${this.o.appUrl}/accept-invite?token=${t.token}\n\nLog in or sign up with this email address (${email}) to accept. If you don't know the sender, ignore this email.`);
    return { id: org.inviteId, email, role };
  }

  async listInvites(orgId: string) {
    return (await this.db.query(`SELECT id, email, role, expires_at, created_at FROM invites WHERE org_id = $1 AND accepted_at IS NULL AND expires_at > $2 ORDER BY created_at`, [orgId, this.now()])).rows;
  }

  async revokeInvite(orgId: string, inviteId: string) {
    if (!UUID.test(inviteId)) return false;
    return ((await this.db.query(`DELETE FROM invites WHERE id = $1 AND org_id = $2 AND accepted_at IS NULL`, [inviteId, orgId])).rowCount ?? 0) > 0;
  }

  /** What an invite is for (shown before accepting). Only the holder of the secret link can see this. */
  async previewInvite(token: unknown, userEmail: string) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const r = (await this.db.query(`SELECT i.email, i.role, o.name FROM invites i JOIN orgs o ON o.id = i.org_id WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.expires_at > $2`, [sha256(token), this.now()])).rows[0];
    return r ? { orgName: r.name as string, role: r.role as Role, forYou: r.email === userEmail } : null;
  }

  async acceptInvite(token: unknown, userId: string, userEmail: string) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) throw new OrgError('invalid_invite', 400, 'This invite is invalid or has expired');
    return withTx(this.db, async tx => {
      const inv = (await tx.query(`SELECT id, org_id, email, role FROM invites WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > $2 FOR UPDATE`, [sha256(token), this.now()])).rows[0];
      if (!inv) throw new OrgError('invalid_invite', 400, 'This invite is invalid or has expired');
      if (inv.email !== userEmail) throw new OrgError('wrong_account', 403, 'This invite was sent to a different email address. Log in with that address to accept it.');
      const count = (await tx.query(`SELECT count(*)::int n FROM memberships WHERE org_id = $1`, [inv.org_id])).rows[0].n;
      if (count >= MAX_MEMBERS) throw new OrgError('org_full', 409, 'This organisation has reached its member limit');
      await tx.query(`UPDATE invites SET accepted_at = $2 WHERE id = $1`, [inv.id, this.now()]);
      const ins = await tx.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [inv.org_id, userId, inv.role]);
      return { orgId: inv.org_id as string, role: inv.role as Role, alreadyMember: ins.rowCount === 0 };
    });
  }

  // ---------- roles / removal / deletion ----------
  /** Locks the org's memberships and returns the number of owners. */
  private async lockOwners(tx: Tx, orgId: string) {
    // One queue point per org (the org row) BEFORE the membership rows: concurrent changes wait in line instead of
    // possibly locking the same rows in different orders (a deadlock would surface as a 500).
    await tx.query(`SELECT id FROM orgs WHERE id = $1 FOR UPDATE`, [orgId]);
    await tx.query(`SELECT 1 FROM memberships WHERE org_id = $1 FOR UPDATE`, [orgId]);
    return (await tx.query(`SELECT count(*)::int n FROM memberships WHERE org_id = $1 AND role = 'owner'`, [orgId])).rows[0].n as number;
  }

  async changeRole(orgId: string, targetUser: string, role: unknown) {
    if (role !== 'owner' && role !== 'member') throw new OrgError('invalid_role', 400, 'Role must be owner or member');
    if (!UUID.test(targetUser)) throw new OrgError('not_found', 404, 'Not found');
    await withTx(this.db, async tx => {
      const owners = await this.lockOwners(tx, orgId);
      const cur = (await tx.query(`SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, targetUser])).rows[0];
      if (!cur) throw new OrgError('not_found', 404, 'Not found');
      if (cur.role === 'owner' && role === 'member' && owners <= 1) throw new OrgError('last_owner', 409, 'An organisation needs at least one owner. Make someone else owner first.');
      await tx.query(`UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2`, [orgId, targetUser, role]);
    });
  }

  async removeMember(orgId: string, targetUser: string) {
    if (!UUID.test(targetUser)) throw new OrgError('not_found', 404, 'Not found');
    await withTx(this.db, async tx => {
      const owners = await this.lockOwners(tx, orgId);
      const cur = (await tx.query(`SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, targetUser])).rows[0];
      if (!cur) throw new OrgError('not_found', 404, 'Not found');
      if (cur.role === 'owner' && owners <= 1) throw new OrgError('last_owner', 409, 'The last owner can\'t leave. Make someone else owner, or delete the organisation.');
      await tx.query(`DELETE FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, targetUser]);
    });
  }

  /** Deletes the org and everything it owns (cascades). Caller must type the exact name to confirm. */
  async delete(orgId: string, confirmName: unknown) {
    const org = await this.get(orgId);
    if (!org) throw new OrgError('not_found', 404, 'Not found');
    if (confirmName !== org.name) throw new OrgError('confirm_name', 400, 'Type the organisation name exactly to confirm deletion');
    await this.db.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
  }
}

function cleanName(name: unknown): string {
  if (typeof name !== 'string') throw new OrgError('invalid_name', 400, 'Name is required');
  // No control / invisible / bidi-override characters (they make one org look like another in lists and emails).
  const n = name.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!n || n.length > 100 || /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/.test(n)) throw new OrgError('invalid_name', 400, 'Use 1-100 visible characters');
  return n;
}
