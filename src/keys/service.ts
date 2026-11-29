/**
 * Org API keys (for CI / scripts calling /v1/*).
 *  - Format: tp_live_<6-char prefix><43-char secret>  (256 bits of randomness; the recognisable "tp_live_" lets secret
 *    scanners such as GitHub's spot leaked keys).
 *  - The full key is shown ONCE at creation; only its SHA-256 is stored. Lists show name + prefix + last use.
 *  - Keys belong to the org, not the person: they keep working if their creator leaves; owners revoke them.
 *  - Failed key attempts are limited per IP (shared via the DB), but a VALID key always works (no lockout of real customers
 *    behind a shared IP, see round 6).
 */
import { randomInt } from 'node:crypto';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { sha256 } from '../accounts/crypto.js';
import { UUID, OrgError } from '../orgs/service.js';
import { take } from '../platform/ratelimit.js';

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const b62 = (n: number) => Array.from({ length: n }, () => B62[randomInt(62)]).join('');
export const KEY_RE = /^tp_live_[A-Za-z0-9]{6}[A-Za-z0-9]{43}$/;
const MAX_ACTIVE_KEYS = 25;
const FAIL_LIMIT = { max: 30, windowMin: 15 };

export interface KeyIdentity { orgId: string; keyId: string; }

export class ApiKeys {
  constructor(private db: Db, private o: { now?: () => Date } = {}) {}
  private now() { return this.o.now?.() ?? new Date(); }

  async create(orgId: string, userId: string, name: unknown) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/.test(name))
      throw new OrgError('invalid_name', 400, 'Give the key a name (1-100 visible characters), e.g. "GitHub Actions"');
    const prefix = 'tp_live_' + b62(6);
    // 43 base62 chars ≈ 256 bits
    const key = prefix + b62(43);
    return withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM orgs WHERE id = $1 FOR UPDATE`, [orgId]);
      const n = (await tx.query(`SELECT count(*)::int n FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL`, [orgId])).rows[0].n;
      if (n >= MAX_ACTIVE_KEYS) throw new OrgError('too_many_keys', 429, `At most ${MAX_ACTIVE_KEYS} active keys. Revoke unused ones first.`);
      const r = (await tx.query(`INSERT INTO api_keys (org_id, name, prefix, key_hash, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
        [orgId, name.trim(), prefix, sha256(key), userId, this.now()])).rows[0];
      return { id: r.id as string, name: name.trim(), prefix, key, createdAt: r.created_at, notice: 'Copy this key now: it will not be shown again.' };
    });
  }

  async list(orgId: string) {
    return (await this.db.query(`SELECT k.id, k.name, k.prefix, k.created_at, k.last_used_at, k.revoked_at, u.email AS created_by
      FROM api_keys k LEFT JOIN users u ON u.id = k.created_by WHERE k.org_id = $1 ORDER BY k.created_at DESC`, [orgId])).rows;
  }

  /** Idempotent. False if the key doesn't exist in THIS org. */
  async revoke(orgId: string, keyId: string) {
    if (!UUID.test(keyId)) return false;
    const r = await this.db.query(`UPDATE api_keys SET revoked_at = COALESCE(revoked_at, $3) WHERE id = $1 AND org_id = $2`, [keyId, orgId, this.now()]);
    return (r.rowCount ?? 0) > 0;
  }

  /** Org + key details for an authenticated key (always scoped by BOTH ids). */
  async describe(k: KeyIdentity) {
    const r = (await this.db.query(`SELECT o.id, o.name, k.name AS key_name, k.prefix FROM api_keys k JOIN orgs o ON o.id = k.org_id WHERE k.id = $1 AND k.org_id = $2`, [k.keyId, k.orgId])).rows[0];
    return r ? { org: { id: r.id as string, name: r.name as string }, key: { id: k.keyId, name: r.key_name as string, prefix: r.prefix as string } } : null;
  }

  /**
   * Resolves a presented key. Returns the identity, 'invalid', or 'rate_limited'.
   * A valid key is checked FIRST, so it works even from an address that is blocked for failed attempts.
   */
  async authenticate(raw: unknown, ip: string): Promise<KeyIdentity | 'invalid' | 'rate_limited' | 'suspended'> {
    if (typeof raw === 'string' && KEY_RE.test(raw)) {
      const r = (await this.db.query(`SELECT k.id, k.org_id, k.last_used_at, o.suspended_at FROM api_keys k JOIN orgs o ON o.id = k.org_id WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, [sha256(raw)])).rows[0];
      if (r?.suspended_at) return 'suspended';   // SCOPE-12
      if (r) {
        const now = this.now();
        if (!r.last_used_at || now.getTime() - r.last_used_at.getTime() > 60_000) await this.db.query(`UPDATE api_keys SET last_used_at = $2 WHERE id = $1`, [r.id, now]);
        return { orgId: r.org_id, keyId: r.id };
      }
    }
    // atomic: a burst of bad keys can't all slip past the limit
    return (await take(this.db, 'api_key_fail_ip', ip, FAIL_LIMIT.max, FAIL_LIMIT.windowMin * 60_000, this.now())) ? 'invalid' : 'rate_limited';
  }
}

/** Reads a key from "Authorization: Bearer <key>" or "x-api-key". */
export function presentedKey(headers: Record<string, unknown>): string | undefined {
  const a = headers.authorization;
  if (typeof a === 'string' && /^Bearer\s+/i.test(a)) return a.replace(/^Bearer\s+/i, '').trim();
  const x = headers['x-api-key'];
  return typeof x === 'string' ? x.trim() : undefined;
}

