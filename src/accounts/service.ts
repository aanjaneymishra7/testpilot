/**
 * Accounts: sign up, email verification, login/logout, password reset, sessions.
 *
 * Rules (SCOPE-2.md):
 *  - No account enumeration: sign up, "forgot password" and failed logins answer the same for existing and unknown emails,
 *    in the same time (password hashing always happens; emails are sent in the background).
 *  - Login attempts are limited per email (10 / 15 min, also for emails that don't exist) and per IP (100 / 15 min),
 *    shared by every server through the database, reserved ATOMICALLY before the password is checked (bursts can't slip
 *    through). A browser that has logged in successfully before ("device" cookie) is limited on its own instead, so a
 *    shared IP or an attacker hammering your email doesn't lock you out (OWASP device cookies).
 *  - Tokens (session, verification, reset) are random 256-bit values; only their SHA-256 is stored.
 *    Verification/reset tokens are single-use (atomic) and expire (24 h / 1 h).
 *  - A password reset logs the user out everywhere and proves the inbox (marks the email verified).
 */
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { hashPassword, verifyPassword, dummyHash, needsRehash, passwordProblem, newToken, sha256, normalizeEmail } from './crypto.js';
import type { Mailer } from './mailer.js';
import { take, release } from '../platform/ratelimit.js';
import { HashBusyError } from './hashpool.js';

export interface AccountsOptions {
  appUrl: string;                       // e.g. https://app.testpilot.dev (links in emails)
  sessionDays?: number;                 // absolute lifetime (default 30)
  sessionIdleDays?: number;             // logged out after this long unused (default 7)
  maxSessionsPerUser?: number;          // oldest dropped beyond this (default 20)
  now?: () => Date;
  /** Private beta: invite code -> how many accounts it may create (null = no limit). Unset/empty = open signup.
   *  People with a pending organisation invite can always sign up (so beta users can add teammates). */
  betaCodes?: Map<string, number | null>;
}

/** TP_BETA_CODES="LAUNCH-2026:50,FRIENDS-ABCD" -> Map. Throws a plain-words error. */
export function parseBetaCodes(v: string | undefined): Map<string, number | null> | undefined {
  if (!v || !v.trim()) return undefined;
  const m = new Map<string, number | null>();
  for (const part of v.split(',').map(x => x.trim()).filter(Boolean)) {
    const [code, max, extra] = part.split(':');
    if (extra !== undefined || !/^[A-Za-z0-9-]{6,64}$/.test(code)) throw new Error(`TP_BETA_CODES: "${part.slice(0, 70)}" is not valid. Use 6-64 letters, digits or dashes, optionally followed by :max-uses (e.g. LAUNCH-2026:50)`);
    if (max !== undefined && !/^[1-9][0-9]{0,6}$/.test(max)) throw new Error(`TP_BETA_CODES: the limit after "${code}:" must be a whole number from 1`);
    m.set(code.toUpperCase(), max === undefined ? null : Number(max));
  }
  return m;
}
export interface SessionInfo { userId: string; email: string; emailVerified: boolean; csrfToken: string; }

const LIMITS = {
  login_attempt_email: { max: 10, windowMin: 15 },
  login_attempt_ip: { max: 100, windowMin: 15 },
  login_attempt_device: { max: 10, windowMin: 15 },
  signup_ip: { max: 20, windowMin: 60 },
  signup_notice: { max: 1, windowMin: 24 * 60 },   // "someone tried to sign up with your email": once a day per address
  reset_mail: { max: 3, windowMin: 60 },
  verify_mail: { max: 3, windowMin: 60 },
  account_password: { max: 10, windowMin: 15 },   // SCOPE-12: change password / delete account, per user
} as const;
type Kind = keyof typeof LIMITS;
const MAX_DEVICES_PER_USER = 20;

export class Accounts {
  private pending = new Set<Promise<unknown>>();
  constructor(private db: Db, private mailer: Mailer, private o: AccountsOptions) {}
  /** SCOPE-15: the settings store shares the accounts database. */
  get database(): Db { return this.db; }
  private now() { return this.o.now?.() ?? new Date(); }

  /** Waits for background emails (tests, graceful shutdown). */
  async flush() { while (this.pending.size) await Promise.allSettled([...this.pending]); }

  private mail(to: string, subject: string, text: string) {
    const p = this.mailer.send({ to, subject, text }).catch(e => console.error(`[testpilot] could not send "${subject}" email: ${e?.message ?? e}`));
    this.pending.add(p); p.finally(() => this.pending.delete(p));
  }

  // ---------- rate limits (atomic: see platform/ratelimit.ts) ----------
  private take(kind: Kind, key: string) { return take(this.db, kind, key, LIMITS[kind].max, LIMITS[kind].windowMin * 60_000, this.now()); }

  // ---------- sign up / verification ----------
  /** Always answers "check your email" for a valid request, whether or not the email already has an account. */
  /** Invite-only while TP_BETA_CODES has codes or any admin-made code (SCOPE-13) is on. */
  async betaOn() {
    return !!this.o.betaCodes?.size || !!(await this.db.query(`SELECT 1 FROM invite_codes WHERE disabled_at IS NULL LIMIT 1`)).rows[0];
  }
  /** A usable code's account limit (null = none), or undefined if the code doesn't exist / is turned off. */
  private async codeLimit(code: string, db: { query: Db['query'] } = this.db): Promise<{ max: number | null } | undefined> {
    if (this.o.betaCodes?.has(code)) return { max: this.o.betaCodes.get(code)! };
    const r = (await db.query(`SELECT max_uses FROM invite_codes WHERE code = $1 AND disabled_at IS NULL`, [code])).rows[0];
    return r ? { max: r.max_uses ?? null } : undefined;
  }
  async signup(rawEmail: unknown, password: unknown, ip: string, rawCode?: unknown): Promise<{ ok: true } | { ok: false; error: 'invalid_email' | 'weak_password' | 'rate_limited' | 'invite_required' | 'invite_used_up'; message: string }> {
    const email = normalizeEmail(rawEmail);
    if (!email) return { ok: false, error: 'invalid_email', message: 'Enter a valid email address' };
    const weak = passwordProblem(password, email);
    if (weak) return { ok: false, error: 'weak_password', message: weak };
    if (!(await this.take('signup_ip', ip))) return { ok: false, error: 'rate_limited', message: 'Too many sign-ups from your network. Try again later.' };   // before the code check: guessing codes is rate-limited
    let code: string | null = null;
    if (await this.betaOn()) {
      const c = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
      if (c && /^[A-Z0-9-]{6,64}$/.test(c) && await this.codeLimit(c)) code = c;
      else if (!(await this.db.query(`SELECT 1 FROM invites WHERE email = $1 AND accepted_at IS NULL AND expires_at > $2`, [email, this.now()])).rows[0])
        return { ok: false, error: 'invite_required', message: c ? 'That invite code isn\'t valid. Check it and try again.' : 'TestPilot is in private beta. Enter the invite code you were given.' };
    }
    const hash = await hashPassword(password as string); // always: same time for new and existing emails
    const ins = await withTx(this.db, async tx => {
      if (code) {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('beta:' || $1))`, [code]);   // two signups can't both take the last place
        const lim = await this.codeLimit(code, tx);   // again, under the lock: it may have been turned off meanwhile
        if (!lim) return 'turned_off' as const;
        if (lim.max != null && (await tx.query(`SELECT count(*)::int n FROM beta_signups WHERE code = $1`, [code])).rows[0].n >= lim.max) return 'used_up' as const;
      }
      const r = await tx.query(`INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id`, [email, hash]);
      if (code && r.rows[0]) await tx.query(`INSERT INTO beta_signups (user_id, code) VALUES ($1, $2)`, [r.rows[0].id, code]);
      return r;
    });
    if (ins === 'used_up') return { ok: false, error: 'invite_used_up', message: 'That invite code has been used up. Ask for a new one.' };
    if (ins === 'turned_off') return { ok: false, error: 'invite_required', message: 'That invite code isn\'t valid. Check it and try again.' };
    if (ins.rows[0]) await this.sendVerification(ins.rows[0].id, email);
    else if (await this.take('signup_notice', email)) this.mail(email, 'Someone tried to sign up with your email',
      `Someone (maybe you) tried to create a TestPilot account with this email, but you already have one.\n\nLog in: ${this.o.appUrl}/login\nForgot your password? ${this.o.appUrl}/forgot-password\n\nIf this wasn't you, you can ignore this email.`);
    return { ok: true };
  }

  private async sendVerification(userId: string, email: string) {
    if (!(await this.take('verify_mail', email))) return;
    const t = newToken();
    await this.db.query(`INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'verify_email', $3)`,
      [t.hash, userId, new Date(this.now().getTime() + 24 * 3_600_000)]);
    this.mail(email, 'Confirm your email for TestPilot', `Confirm your email address (link valid 24 hours):\n${this.o.appUrl}/verify-email?token=${t.token}\n\nIf you didn't sign up, ignore this email.`);
  }

  /** "Send the verification email again". Same answer whatever the email. */
  async resendVerification(rawEmail: unknown): Promise<void> {
    const email = normalizeEmail(rawEmail); if (!email) return;
    const u = (await this.db.query(`SELECT id, email_verified_at FROM users WHERE email = $1`, [email])).rows[0];
    if (u && !u.email_verified_at) await this.sendVerification(u.id, email);
  }

  /** Consumes a verification token (once). */
  async verifyEmail(token: unknown): Promise<boolean> {
    const userId = await this.consume(token, 'verify_email');
    if (!userId) return false;
    await this.db.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, $2) WHERE id = $1`, [userId, this.now()]);
    return true;
  }

  /** Atomically marks a one-time token used; returns its user, or null if unknown/expired/used. */
  private async consume(token: unknown, purpose: 'verify_email' | 'reset_password', db: { query: Db['query'] } = this.db): Promise<string | null> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const r = await db.query(`UPDATE auth_tokens SET used_at = $3 WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > $3 RETURNING user_id`,
      [sha256(token), purpose, this.now()]);
    return r.rows[0]?.user_id ?? null;
  }

  // ---------- login / sessions ----------
  async login(rawEmail: unknown, password: unknown, ip: string, deviceToken?: string): Promise<
    { ok: true; token: string; session: SessionInfo; newDeviceToken?: string } | { ok: false; error: 'invalid_credentials' | 'rate_limited' | 'email_not_verified' | 'busy' | 'suspended' }> {
    const email = normalizeEmail(rawEmail) ?? (typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase().slice(0, 254) : '');
    // Reserve the attempt BEFORE checking anything. Known browser: its own allowance. Otherwise: per IP AND per email.
    const device = await this.deviceFor(deviceToken, email);
    const held: string[] = [];
    if (device) {
      const d = await this.take('login_attempt_device', device.key); if (!d) return { ok: false, error: 'rate_limited' }; held.push(d);
    } else {
      const i = await this.take('login_attempt_ip', ip); if (!i) return { ok: false, error: 'rate_limited' };
      const e = await this.take('login_attempt_email', email); if (!e) { await release(this.db, i); return { ok: false, error: 'rate_limited' }; }
      held.push(i, e);
    }
    const giveBack = () => Promise.all(held.map(id => release(this.db, id)));
    const u = normalizeEmail(rawEmail) ? (await this.db.query(`SELECT id, email, password_hash, email_verified_at, suspended_at FROM users WHERE email = $1`, [email])).rows[0] : undefined;
    let good: boolean;
    try { good = await verifyPassword(typeof password === 'string' ? password : '', u?.password_hash ?? await dummyHash()); }
    catch (e) { if (e instanceof HashBusyError) { await giveBack(); return { ok: false, error: 'busy' }; } throw e; }
    if (!u || !good) return { ok: false, error: 'invalid_credentials' };            // the reservations stay: they were failures
    await giveBack();                                                              // a correct password doesn't use up anyone's budget
    // Only someone who knows the password learns the email isn't verified yet.
    if (u.suspended_at) return { ok: false, error: 'suspended' };   // SCOPE-12: only someone who knows the password learns this
    if (!u.email_verified_at) { await this.sendVerification(u.id, u.email); return { ok: false, error: 'email_not_verified' }; }
    await this.db.query(`DELETE FROM rate_events WHERE kind = 'login_attempt_email' AND key = $1`, [email]);
    if (device) await this.db.query(`DELETE FROM rate_events WHERE kind = 'login_attempt_device' AND key = $1`, [device.key]);
    if (needsRehash(u.password_hash)) await this.db.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [u.id, await hashPassword(password as string)]);
    const newDeviceToken = device ? undefined : await this.newDevice(u.id);
    return { ok: true, ...(await this.createSession(u.id, u.email)), newDeviceToken };
  }

  /** A remembered browser of the user with this email, or null. */
  private async deviceFor(token: unknown, email: string) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token) || !email) return null;
    const h = sha256(token);
    const r = (await this.db.query(`SELECT d.user_id FROM device_tokens d JOIN users u ON u.id = d.user_id WHERE d.token_hash = $1 AND u.email = $2`, [h, email])).rows[0];
    if (!r) return null;
    await this.db.query(`UPDATE device_tokens SET last_used_at = $2 WHERE token_hash = $1`, [h, this.now()]);
    return { key: h.toString('hex'), userId: r.user_id as string };
  }
  private async newDevice(userId: string) {
    const t = newToken();
    await withTx(this.db, async tx => {
      await tx.query(`INSERT INTO device_tokens (token_hash, user_id, created_at, last_used_at) VALUES ($1, $2, $3, $3)`, [t.hash, userId, this.now()]);
      await tx.query(`DELETE FROM device_tokens WHERE token_hash IN (SELECT token_hash FROM device_tokens WHERE user_id = $1 ORDER BY last_used_at DESC OFFSET $2)`, [userId, MAX_DEVICES_PER_USER]);
    });
    return t.token;
  }

  private async createSession(userId: string, email: string) {
    const t = newToken(); const csrf = newToken().token;
    const now = this.now();
    await withTx(this.db, async tx => {
      await tx.query(`INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $4, $4, $5)`,
        [t.hash, userId, csrf, now, new Date(now.getTime() + (this.o.sessionDays ?? 30) * 86_400_000)]);
      // Cap sessions per user: oldest go first.
      await tx.query(`DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE user_id = $1 ORDER BY created_at DESC, token_hash OFFSET $2)`,
        [userId, this.o.maxSessionsPerUser ?? 20]);
    });
    return { token: t.token, session: { userId, email, emailVerified: true, csrfToken: csrf } };
  }

  /** Looks up a session cookie. Expired or idle sessions are deleted and return null. */
  async session(token: unknown): Promise<SessionInfo | null> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const h = sha256(token); const now = this.now();
    const r = (await this.db.query(`SELECT s.user_id, s.csrf_token, s.expires_at, s.last_seen_at, u.email, u.email_verified_at, u.suspended_at
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`, [h])).rows[0];
    if (!r) return null;
    if (r.suspended_at) { await this.db.query(`DELETE FROM sessions WHERE token_hash = $1`, [h]); return null; }   // SCOPE-12: suspended = logged out
    const idleMs = (this.o.sessionIdleDays ?? 7) * 86_400_000;
    if (r.expires_at <= now || now.getTime() - r.last_seen_at.getTime() > idleMs) {
      await this.db.query(`DELETE FROM sessions WHERE token_hash = $1`, [h]);
      return null;
    }
    if (now.getTime() - r.last_seen_at.getTime() > 5 * 60_000) await this.db.query(`UPDATE sessions SET last_seen_at = $2 WHERE token_hash = $1`, [h, now]);
    return { userId: r.user_id, email: r.email, emailVerified: !!r.email_verified_at, csrfToken: r.csrf_token };
  }

  async logout(token: unknown) { if (typeof token === 'string' && token.length <= 100) await this.db.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]); }
  async logoutEverywhere(userId: string) { await this.db.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]); }

  // ---------- password reset ----------
  /** Always the same answer. Sends at most 3 reset emails per hour per address. */
  /** Returns what happened, for the logged-in Settings page; the public route never reveals it. */
  async forgotPassword(rawEmail: unknown): Promise<'sent' | 'limited' | 'none'> {
    const email = normalizeEmail(rawEmail); if (!email) return 'none';
    const u = (await this.db.query(`SELECT id FROM users WHERE email = $1`, [email])).rows[0];
    if (!u) return 'none';
    if (!(await this.take('reset_mail', email))) return 'limited';
    const t = newToken();
    await withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [u.id]);          // concurrent requests: one live link at a time
      await tx.query(`UPDATE auth_tokens SET used_at = $2 WHERE user_id = $1 AND purpose = 'reset_password' AND used_at IS NULL`, [u.id, this.now()]); // only the newest link works
      await tx.query(`INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'reset_password', $3)`, [t.hash, u.id, new Date(this.now().getTime() + 3_600_000)]);
    });
    this.mail(email, 'Reset your TestPilot password', `Reset your password (link valid 1 hour, works once):\n${this.o.appUrl}/reset-password?token=${t.token}\n\nIf you didn't ask for this, ignore this email: your password stays the same.`);
    return 'sent';
  }

  /** SCOPE-14: an admin sends the normal reset link (no per-address limit; the admin action is audited). Returns the email. */
  async sendResetLink(userId: string): Promise<string | null> {
    const u = (await this.db.query(`SELECT id, email FROM users WHERE id = $1`, [userId])).rows[0];
    if (!u) return null;
    const t = newToken();
    await withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [u.id]);
      await tx.query(`UPDATE auth_tokens SET used_at = $2 WHERE user_id = $1 AND purpose = 'reset_password' AND used_at IS NULL`, [u.id, this.now()]);
      await tx.query(`INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'reset_password', $3)`, [t.hash, u.id, new Date(this.now().getTime() + 3_600_000)]);
    });
    this.mail(u.email, 'Reset your TestPilot password', `TestPilot support sent you a link to set a new password (valid 1 hour, works once):\n${this.o.appUrl}/reset-password?token=${t.token}\n\nIf you didn't ask for this, you can ignore this email: your password stays the same.`);
    return u.email;
  }

  async resetPassword(token: unknown, newPassword: unknown): Promise<{ ok: true } | { ok: false; error: 'invalid_token' | 'weak_password'; message: string }> {
    // Check the password BEFORE using up the token, so a typo doesn't burn the link.
    const peek = typeof token === 'string' && /^[A-Za-z0-9_-]{20,100}$/.test(token)
      ? (await this.db.query(`SELECT u.email FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.purpose = 'reset_password' AND t.used_at IS NULL AND t.expires_at > $2`, [sha256(token), this.now()])).rows[0]
      : undefined;
    if (!peek) return { ok: false, error: 'invalid_token', message: 'This reset link is invalid or has expired. Ask for a new one.' };
    const weak = passwordProblem(newPassword, peek.email);
    if (weak) return { ok: false, error: 'weak_password', message: weak };
    const hash = await hashPassword(newPassword as string);
    const done = await withTx(this.db, async tx => {
      const userId = await this.consume(token, 'reset_password', tx);
      if (!userId) return false;
      await tx.query(`UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, $3) WHERE id = $1`, [userId, hash, this.now()]);
      await tx.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);                  // logged out everywhere
      await tx.query(`UPDATE auth_tokens SET used_at = $2 WHERE user_id = $1 AND purpose = 'reset_password' AND used_at IS NULL`, [userId, this.now()]);
      await tx.query(`DELETE FROM rate_events WHERE kind = 'login_attempt_email' AND key = $1`, [peek.email]);
      await tx.query(`DELETE FROM device_tokens WHERE user_id = $1`, [userId]);              // a reset forgets every remembered browser
      return true;
    });
    if (!done) return { ok: false, error: 'invalid_token', message: 'This reset link is invalid or has expired. Ask for a new one.' };
    this.mail(peek.email, 'Your TestPilot password was changed', 'Your password was just changed and all your sessions were logged out.\nIf this wasn\'t you, reset your password now and contact support.');
    return { ok: true };
  }

  // ---------- SCOPE-12: the Account page ----------
  /** A session's public id: the first 16 hex characters of the token's SHA-256 (never the token itself). */
  private static sid(hash: Buffer) { return hash.toString('hex').slice(0, 16); }

  async account(userId: string, currentToken: string | undefined) {
    const u = (await this.db.query(`SELECT email, created_at, email_verified_at FROM users WHERE id = $1`, [userId])).rows[0];
    const orgs = (await this.db.query(`SELECT o.id, o.name, m.role,
        (SELECT count(*)::int FROM memberships x WHERE x.org_id = o.id) AS members,
        (SELECT count(*)::int FROM memberships x WHERE x.org_id = o.id AND x.role = 'owner') AS owners
      FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.name`, [userId])).rows;
    const cur = typeof currentToken === 'string' ? Accounts.sid(sha256(currentToken)) : '';
    const sessions = (await this.db.query(`SELECT token_hash, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND expires_at > $2 ORDER BY last_seen_at DESC LIMIT 50`,
      [userId, this.now()])).rows.map(r => ({ id: Accounts.sid(r.token_hash), createdAt: r.created_at, lastSeenAt: r.last_seen_at, current: Accounts.sid(r.token_hash) === cur }));
    return { email: u.email, createdAt: u.created_at, emailVerified: !!u.email_verified_at, orgs, sessions,
      // What deleting the account would do (shown before the person confirms).
      deletion: { blockedBy: orgs.filter(o => o.role === 'owner' && o.owners === 1 && o.members > 1).map(o => o.name),
                  deletesOrgs: orgs.filter(o => o.members === 1).map(o => o.name) } };
  }

  async revokeSession(userId: string, id: unknown) {
    if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) return false;
    return ((await this.db.query(`DELETE FROM sessions WHERE user_id = $1 AND substr(encode(token_hash, 'hex'), 1, 16) = $2`, [userId, id])).rowCount ?? 0) > 0;
  }

  async logoutOthers(userId: string, currentToken: string | undefined) {
    const h = typeof currentToken === 'string' ? sha256(currentToken) : Buffer.alloc(32);
    return (await this.db.query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2`, [userId, h])).rowCount ?? 0;
  }

  /** The person's current password, checked under a per-user limit (10 tries / 15 min). */
  private async checkPassword(userId: string, password: unknown): Promise<'ok' | 'wrong' | 'rate_limited' | 'busy'> {
    const t = await this.take('account_password', userId); if (!t) return 'rate_limited';
    const u = (await this.db.query(`SELECT password_hash FROM users WHERE id = $1`, [userId])).rows[0];
    let good: boolean;
    try { good = !!u && await verifyPassword(typeof password === 'string' ? password : '', u.password_hash); }
    catch (e) { if (e instanceof HashBusyError) { await release(this.db, t); return 'busy'; } throw e; }
    if (good) await release(this.db, t);   // only failures count
    return good ? 'ok' : 'wrong';
  }

  async changePassword(userId: string, email: string, current: unknown, next: unknown, currentToken: string | undefined)
    : Promise<{ ok: true; loggedOut: number } | { ok: false; error: string; message: string; status: number }> {
    const weak = passwordProblem(next, email);
    if (weak) return { ok: false, error: 'weak_password', message: weak, status: 400 };
    const c = await this.checkPassword(userId, current);
    if (c !== 'ok') return denied(c);
    const hash = await hashPassword(next as string);
    const h = typeof currentToken === 'string' ? sha256(currentToken) : Buffer.alloc(32);
    const loggedOut = await withTx(this.db, async tx => {
      await tx.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [userId, hash]);
      await tx.query(`DELETE FROM device_tokens WHERE user_id = $1`, [userId]);
      await tx.query(`UPDATE auth_tokens SET used_at = $2 WHERE user_id = $1 AND purpose = 'reset_password' AND used_at IS NULL`, [userId, this.now()]);
      return (await tx.query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2`, [userId, h])).rowCount ?? 0;   // every other device
    });
    this.mail(email, 'Your TestPilot password was changed', 'Your password was just changed from your Account page, and your other devices were logged out.\nIf this wasn\'t you, reset your password now and contact support.');
    return { ok: true, loggedOut };
  }

  async deleteAccount(userId: string, email: string, confirmEmail: unknown, password: unknown)
    : Promise<{ ok: true; deletedOrgs: string[] } | { ok: false; error: string; message: string; status: number }> {
    if (typeof confirmEmail !== 'string' || confirmEmail.trim().toLowerCase() !== email) return { ok: false, error: 'confirm_email', message: 'Type your email address exactly to confirm.', status: 400 };
    const c = await this.checkPassword(userId, password);
    if (c !== 'ok') return denied(c);
    return withTx(this.db, async tx => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [userId]);
      const orgs = (await tx.query(`SELECT o.id, o.name, m.role,
          (SELECT count(*)::int FROM memberships x WHERE x.org_id = o.id) AS members,
          (SELECT count(*)::int FROM memberships x WHERE x.org_id = o.id AND x.role = 'owner') AS owners
        FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 FOR UPDATE OF o`, [userId])).rows;
      const blocked = orgs.filter(o => o.role === 'owner' && o.owners === 1 && o.members > 1);
      if (blocked.length) return { ok: false as const, error: 'last_owner', status: 409,
        message: `You're the only owner of ${blocked.map(o => `"${o.name}"`).join(', ')}, which has other members. Make someone else owner first, or delete it.` };
      const alone = orgs.filter(o => o.members === 1);
      if (alone.length) await tx.query(`DELETE FROM orgs WHERE id = ANY($1::uuid[])`, [alone.map(o => o.id)]);
      await tx.query(`DELETE FROM users WHERE id = $1`, [userId]);   // sessions, memberships, tokens go with it
      return { ok: true as const, deletedOrgs: alone.map(o => o.name) };
    });
  }
}

function denied(c: 'wrong' | 'rate_limited' | 'busy') {
  return c === 'wrong' ? { ok: false as const, error: 'wrong_password', message: 'Your current password is wrong.', status: 403 }
    : c === 'rate_limited' ? { ok: false as const, error: 'rate_limited', message: 'Too many wrong passwords. Wait 15 minutes.', status: 429 }
    : { ok: false as const, error: 'busy', message: 'Too busy right now. Try again in a moment.', status: 503 };
}
