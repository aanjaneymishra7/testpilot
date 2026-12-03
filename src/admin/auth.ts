/**
 * SCOPE-14: super-admin accounts, separate from customer users.
 *  - Login needs email + password + a 6-digit authenticator code, every time. All failures look the same and take the
 *    same minimum time. 5 failures per email / 10 per IP in 15 minutes. A code (time step) is accepted only once.
 *  - Sessions: own table and cookie, own CSRF token. Idle 30 minutes or 8 hours after login, whichever is first.
 *  - Created and reset only by another admin or by support.sh on the server: both give a one-time password that must be
 *    changed before anything else works, plus a fresh authenticator secret. Nothing is ever emailed.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { hashPassword, verifyPassword, dummyHash, passwordProblem, sha256, normalizeEmail, HashBusyError } from '../accounts/crypto.js';
import type { SecretBox } from '../platform/secrets.js';
import { hotp } from '../otp/totp.js';
import { take, release } from '../platform/ratelimit.js';
import { OrgError } from '../orgs/service.js';

export const IDLE_MS = 30 * 60_000;
export const MAX_MS = 8 * 3_600_000;
const WINDOW = 15 * 60_000;
const STEP = 30;
const LOGIN_FLOOR_MS = 400;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf: Buffer) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
/** One-time password: 4 groups of 5 from an unambiguous alphabet (~95 bits). */
const PW_CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function oneTimePassword() {
  return Array.from({ length: 4 }, () => Array.from(randomBytes(5), b => PW_CHARS[b % PW_CHARS.length]).join('')).join('-');
}

export interface AdminSession { adminId: string; email: string; csrfToken: string; mustChangePassword: boolean; }
export interface NewCredentials { id: string; email: string; password: string; totpSecret: string; otpauth: string; }

export class AdminAuth {
  private now: () => Date;
  constructor(private db: Db, private box: SecretBox, o: { now?: () => Date; issuer?: string } = {}) {
    this.now = o.now ?? (() => new Date());
    this.issuer = o.issuer ?? 'TestPilot Admin';
  }
  private issuer: string;

  private seal(adminId: string, secret: string) { return this.box.seal('admin:' + adminId, { s: secret }); }
  private secretOf(adminId: string, blob: Buffer): string { return this.box.open<{ s: string }>('admin:' + adminId, blob).s; }

  private credentials(id: string, email: string, password: string, secret: string): NewCredentials {
    const label = encodeURIComponent(`${this.issuer}:${email}`);
    return { id, email, password, totpSecret: secret, otpauth: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(this.issuer)}&algorithm=SHA1&digits=6&period=30` };
  }

  /** A new admin with a one-time password and a new authenticator secret. `by` is the creating admin or "server". */
  async create(rawEmail: unknown, by: string): Promise<NewCredentials> {
    const email = normalizeEmail(rawEmail);
    if (!email) throw new OrgError('bad_request', 400, 'Enter a valid email address.');
    const id = randomUUID(), password = oneTimePassword(), secret = base32(randomBytes(20));
    const hash = await hashPassword(password);
    const r = await this.db.query(`INSERT INTO platform_admins (id, email, password_hash, totp_enc, created_by) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (email) DO NOTHING RETURNING id`, [id, email, hash, this.seal(id, secret), by.slice(0, 254)]);
    if (!r.rows[0]) throw new OrgError('conflict', 409, 'There is already an admin with that email.');
    return this.credentials(id, email, password, secret);
  }

  /** New one-time password + new authenticator secret; every session of that admin ends. Re-enables nothing. */
  async reset(target: { id?: string; email?: string }): Promise<NewCredentials> {
    const a = (await this.db.query(`SELECT id, email FROM platform_admins WHERE ${target.id ? 'id = $1' : 'email = $1'}`,
      [target.id ?? normalizeEmail(target.email) ?? ''])).rows[0];
    if (!a) throw new OrgError('not_found', 404, 'No such admin.');
    const password = oneTimePassword(), secret = base32(randomBytes(20));
    const hash = await hashPassword(password);
    await withTx(this.db, async tx => {
      await tx.query(`UPDATE platform_admins SET password_hash = $2, totp_enc = $3, totp_last_step = 0, must_change_password = true WHERE id = $1`, [a.id, hash, this.seal(a.id, secret)]);
      await tx.query(`DELETE FROM admin_sessions WHERE admin_id = $1`, [a.id]);
    });
    return this.credentials(a.id, a.email, password, secret);
  }

  async list() {
    return (await this.db.query(`SELECT id, email, created_at, created_by, disabled_at, last_login_at, must_change_password,
        (SELECT count(*)::int FROM admin_sessions s WHERE s.admin_id = a.id AND s.expires_at > now()) AS sessions
      FROM platform_admins a ORDER BY created_at`)).rows;
  }

  /** Turn an admin off (logged out at once) or back on. Not yourself, and never the last active admin. */
  async setDisabled(actorId: string, id: string, disabled: boolean) {
    return withTx(this.db, async tx => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('platform_admins', 14))`);
      const a = (await tx.query(`SELECT id, email, disabled_at FROM platform_admins WHERE id = $1`, [id])).rows[0];
      if (!a) throw new OrgError('not_found', 404, 'No such admin.');
      if (disabled) {
        if (id === actorId) throw new OrgError('forbidden', 403, 'You can\'t turn yourself off. Ask another admin.');
        const active = (await tx.query(`SELECT count(*)::int n FROM platform_admins WHERE disabled_at IS NULL`)).rows[0].n;
        if (!a.disabled_at && active <= 1) throw new OrgError('last_admin', 409, 'This is the last active admin.');
        await tx.query(`UPDATE platform_admins SET disabled_at = COALESCE(disabled_at, $2) WHERE id = $1`, [id, this.now()]);
        await tx.query(`DELETE FROM admin_sessions WHERE admin_id = $1`, [id]);
      } else {
        await tx.query(`UPDATE platform_admins SET disabled_at = NULL WHERE id = $1`, [id]);
      }
      return { email: a.email as string, disabled };
    });
  }

  /** Is `code` the current authenticator code (±1 step for clock drift) and newer than the last one used? Returns the step. */
  private codeStep(secret: string, code: unknown, lastStep: number): number | null {
    if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code.replace(/\s/g, ''))) return null;
    const c = Buffer.from(code.replace(/\s/g, ''));
    const key = Buffer.from(base32Decode(secret));
    const t = Math.floor(this.now().getTime() / 1000 / STEP);
    let hit: number | null = null;
    for (const step of [t - 1, t, t + 1]) if (timingSafeEqual(Buffer.from(hotp(key, step)), c) && step > lastStep) hit = step;
    return hit;
  }

  /** Always resolves after at least LOGIN_FLOOR_MS, whatever happened (no timing differences between failure kinds). */
  async login(rawEmail: unknown, password: unknown, code: unknown, ip: string):
    Promise<{ ok: true; token: string; session: AdminSession } | { ok: false; error: 'invalid' | 'rate_limited' | 'busy'; email: string }> {
    const start = performance.now();
    const floor = async () => { const left = LOGIN_FLOOR_MS - (performance.now() - start); if (left > 0) await new Promise(r => setTimeout(r, left + Math.random() * 10)); };
    const email = (normalizeEmail(rawEmail) ?? (typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '')).slice(0, 254);
    try {
      const ipSlot = await take(this.db, 'admin_login_ip', ip, 10, WINDOW, this.now());
      const emailSlot = ipSlot && await take(this.db, 'admin_login_email', email, 5, WINDOW, this.now());
      if (!ipSlot || !emailSlot) { await release(this.db, ipSlot); return { ok: false, error: 'rate_limited', email }; }
      const a = (await this.db.query(`SELECT id, email, password_hash, totp_enc, totp_last_step, must_change_password, disabled_at FROM platform_admins WHERE email = $1`, [email])).rows[0];
      let good: boolean;
      try { good = await verifyPassword(typeof password === 'string' ? password : '', a?.password_hash ?? await dummyHash()); }
      catch (e) { if (e instanceof HashBusyError) { await release(this.db, ipSlot); await release(this.db, emailSlot); return { ok: false, error: 'busy', email }; } throw e; }
      const step = a && good && !a.disabled_at ? this.codeStep(this.secretOf(a.id, a.totp_enc), code, Number(a.totp_last_step)) : null;
      if (!a || !good || a.disabled_at || step === null) return { ok: false, error: 'invalid', email };
      // claim the code atomically: two logins with the same code can't both win
      const claimed = await this.db.query(`UPDATE platform_admins SET totp_last_step = $2, last_login_at = $3 WHERE id = $1 AND totp_last_step < $2 AND disabled_at IS NULL RETURNING id`, [a.id, step, this.now()]);
      if (!claimed.rows[0]) return { ok: false, error: 'invalid', email };
      await release(this.db, ipSlot); await release(this.db, emailSlot);   // only failures count
      const token = randomBytes(32).toString('base64url'), csrf = randomBytes(24).toString('base64url');
      await this.db.query(`INSERT INTO admin_sessions (token_hash, admin_id, csrf_token, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $4, $4, $5)`,
        [sha256(token), a.id, csrf, this.now(), new Date(this.now().getTime() + MAX_MS)]);
      return { ok: true, token, session: { adminId: a.id, email: a.email, csrfToken: csrf, mustChangePassword: a.must_change_password } };
    } finally { await floor(); }
  }

  async session(token: unknown): Promise<AdminSession | null> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const h = sha256(token), now = this.now();
    const r = (await this.db.query(`SELECT s.admin_id, s.csrf_token, s.last_seen_at, s.expires_at, a.email, a.must_change_password, a.disabled_at
      FROM admin_sessions s JOIN platform_admins a ON a.id = s.admin_id WHERE s.token_hash = $1`, [h])).rows[0];
    if (!r) return null;
    if (r.disabled_at || r.expires_at <= now || now.getTime() - r.last_seen_at.getTime() > IDLE_MS) {
      await this.db.query(`DELETE FROM admin_sessions WHERE token_hash = $1`, [h]);
      return null;
    }
    if (now.getTime() - r.last_seen_at.getTime() > 60_000) await this.db.query(`UPDATE admin_sessions SET last_seen_at = $2 WHERE token_hash = $1`, [h, now]);
    return { adminId: r.admin_id, email: r.email, csrfToken: r.csrf_token, mustChangePassword: r.must_change_password };
  }

  async logout(token: unknown) { if (typeof token === 'string' && token.length <= 100) await this.db.query(`DELETE FROM admin_sessions WHERE token_hash = $1`, [sha256(token)]); }

  /** Needs the current password (10 tries / 15 min). Ends the admin's other sessions; clears the one-time flag. */
  async changePassword(s: AdminSession, current: unknown, next: unknown, currentToken: string) {
    const weak = passwordProblem(next, s.email);
    if (weak) throw new OrgError('weak_password', 400, weak);
    if (next === current) throw new OrgError('weak_password', 400, 'Choose a password different from the current one.');
    const slot = await take(this.db, 'admin_password', s.adminId, 10, WINDOW, this.now());
    if (!slot) throw new OrgError('rate_limited', 429, 'Too many wrong passwords. Wait 15 minutes.');
    const a = (await this.db.query(`SELECT password_hash FROM platform_admins WHERE id = $1`, [s.adminId])).rows[0];
    if (!a || !(await verifyPassword(typeof current === 'string' ? current : '', a.password_hash))) throw new OrgError('wrong_password', 403, 'Your current password is wrong.');
    await release(this.db, slot);
    const hash = await hashPassword(next as string);
    await withTx(this.db, async tx => {
      await tx.query(`UPDATE platform_admins SET password_hash = $2, must_change_password = false WHERE id = $1`, [s.adminId, hash]);
      await tx.query(`DELETE FROM admin_sessions WHERE admin_id = $1 AND token_hash <> $2`, [s.adminId, sha256(currentToken)]);
    });
  }
}

function base32Decode(s: string): Buffer {
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of s) { const i = B32.indexOf(ch); if (i < 0) continue; value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
