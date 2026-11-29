/**
 * Domain verification: an org proves it controls a site before TestPilot runs ACTIVE tests against it
 * (writes, fuzzing, form probes, OTP replays, insecure TLS). Replaces the operator list TESTPILOT_TENANT_SITES.
 *
 * Methods (the token is random per org + domain):
 *   dns : TXT record   _testpilot-verify.<host>   =  "testpilot-verify=<token>"     (required for include_subdomains)
 *   file: https://<host>/.well-known/testpilot-verify.txt  containing exactly <token>
 *         fetched through the SSRF guard: public addresses only, IP pinned, HTTPS with a valid certificate,
 *         NO redirects, at most 1 KB, 10 s timeout. Verification can't be turned into a way to probe internal hosts.
 *
 * Rules:
 *   - No public suffixes (com, co.uk, github.io, vercel.app...): nobody "owns" those. IP addresses, single labels and
 *     non-ASCII hosts are refused.
 *   - Verified domains are re-checked daily and right before an active run if the last check is over an hour old.
 *     A failing re-check doesn't unverify at once (a DNS blip must not break CI); after 72 h of failures it does.
 *   - At most 10 checks per domain per hour (we must not become a tool for hammering someone's DNS or site).
 */
import { promises as dnsp } from 'node:dns';
import { randomBytes } from 'node:crypto';
import { getPublicSuffix } from 'tldts';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { guardedFetch, type GuardOptions } from '../net/guard.js';
import { UUID, OrgError } from '../orgs/service.js';
import { take } from '../platform/ratelimit.js';

const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_DOMAINS = 50;
const CHECKS_PER_HOUR = 10;
const RECHECK_EVERY_MS = 24 * 3_600_000;
const FRESH_FOR_ACTIVE_MS = 3_600_000;
const GRACE_MS = 72 * 3_600_000;
export const VERIFY_PATH = '/.well-known/testpilot-verify.txt';

export interface DomainDeps {
  resolveTxt?: (name: string) => Promise<string[][]>;
  guard?: GuardOptions;            // tests: lookupFn / treatAsPublic for local stand-ins of public sites
  fileUrl?: (host: string) => string; // tests only (no port 443 / public CA here); production: https://<host>/.well-known/...
  now?: () => Date;
}

/** Normalises a customer-entered host, or throws a clear error. */
export function normalizeHost(raw: unknown): string {
  if (typeof raw !== 'string') throw new OrgError('invalid_host', 400, 'Enter a domain like staging.example.com');
  let h = raw.trim().toLowerCase();
  if (/^[a-z]+:\/\//.test(h)) { try { h = new URL(h).hostname; } catch { throw new OrgError('invalid_host', 400, 'Enter a domain like staging.example.com'); } }
  h = h.replace(/\.$/, '');
  if (/[^\x21-\x7e]/.test(h)) throw new OrgError('invalid_host', 400, 'Only plain ASCII domains for now (use the xn-- form for international names)');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || h.startsWith('[')) throw new OrgError('invalid_host', 400, 'IP addresses can\'t be verified; use a domain name');
  if (!HOST_RE.test(h) || h.length > 253) throw new OrgError('invalid_host', 400, 'Enter a domain like staging.example.com');
  const suffix = getPublicSuffix(h, { allowPrivateDomains: true });
  if (!suffix || suffix === h) throw new OrgError('public_suffix', 400, `${h} is a public suffix (anyone can register under it), so it can't be verified. Verify your own domain under it instead.`);
  return h;
}

export class Domains {
  constructor(private db: Db, private d: DomainDeps = {}) {}
  private now() { return this.d.now?.() ?? new Date(); }

  instructions(host: string, token: string) {
    return {
      dns: { type: 'TXT', name: `_testpilot-verify.${host}`, value: `testpilot-verify=${token}` },
      file: { url: `https://${host}${VERIFY_PATH}`, content: token },
    };
  }

  async add(orgId: string, rawHost: unknown, includeSubdomains: unknown) {
    const host = normalizeHost(rawHost);
    const subs = includeSubdomains === true;
    const token = randomBytes(32).toString('base64url');
    return withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM orgs WHERE id = $1 FOR UPDATE`, [orgId]);
      if ((await tx.query(`SELECT count(*)::int n FROM domains WHERE org_id = $1`, [orgId])).rows[0].n >= MAX_DOMAINS) throw new OrgError('too_many_domains', 429, `At most ${MAX_DOMAINS} domains`);
      const r = (await tx.query(`INSERT INTO domains (org_id, host, include_subdomains, token, created_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (org_id, host) DO NOTHING RETURNING id`, [orgId, host, subs, token, this.now()])).rows[0];
      if (!r) throw new OrgError('already_added', 409, `${host} is already in this organisation`);
      return { id: r.id as string, host, includeSubdomains: subs, verified: false, instructions: this.instructions(host, token) };
    });
  }

  async list(orgId: string) {
    const rows = (await this.db.query(`SELECT id, host, include_subdomains, token, method, verified_at, last_checked_at, last_error, failing_since FROM domains WHERE org_id = $1 ORDER BY host`, [orgId])).rows;
    return rows.map(r => ({ id: r.id, host: r.host, includeSubdomains: r.include_subdomains, verified: !!r.verified_at, method: r.method, verifiedAt: r.verified_at,
      lastCheckedAt: r.last_checked_at, lastError: r.last_error, failingSince: r.failing_since, instructions: this.instructions(r.host, r.token) }));
  }

  async remove(orgId: string, id: string) {
    if (!UUID.test(id)) return false;
    return ((await this.db.query(`DELETE FROM domains WHERE id = $1 AND org_id = $2`, [id, orgId])).rowCount ?? 0) > 0;
  }

  /** Runs the checks for one domain of this org and records the outcome. */
  async verify(orgId: string, id: string): Promise<{ verified: boolean; method: 'dns' | 'file' | null; error?: string }> {
    if (!UUID.test(id)) throw new OrgError('not_found', 404, 'Not found');
    const row = (await this.db.query(`SELECT id, host, include_subdomains, token, verified_at, failing_since FROM domains WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0];
    if (!row) throw new OrgError('not_found', 404, 'Not found');
    return this.check(row);
  }

  private async check(row: { id: string; host: string; include_subdomains: boolean; token: string; verified_at: Date | null; failing_since: Date | null }) {
    const now = this.now();
    if (!(await take(this.db, 'domain_check', row.id, CHECKS_PER_HOUR, 3_600_000, now)))   // atomic: bursts can't hammer anyone's DNS
      throw new OrgError('too_many_checks', 429, `At most ${CHECKS_PER_HOUR} checks per domain per hour. DNS changes can take a while to appear; try again later.`);

    const errors: string[] = [];
    let method: 'dns' | 'file' | null = null;
    if (await this.dnsOk(row.host, row.token, errors)) method = 'dns';
    else if (!row.include_subdomains && await this.fileOk(row.host, row.token, errors)) method = 'file';
    else if (row.include_subdomains) errors.push('Domains that include subdomains can only be verified with the DNS record');

    if (method) {
      await this.db.query(`UPDATE domains SET verified_at = COALESCE(verified_at, $2), method = $3, last_checked_at = $2, last_error = NULL, failing_since = NULL WHERE id = $1`, [row.id, now, method]);
      return { verified: true, method };
    }
    const error = errors.join('; ').slice(0, 500);
    if (row.verified_at) {
      // Previously verified: keep it during the grace period, then drop it.
      const since = row.failing_since ?? now;
      const expired = now.getTime() - since.getTime() >= GRACE_MS;
      await this.db.query(`UPDATE domains SET last_checked_at = $2, last_error = $3, failing_since = $4, verified_at = CASE WHEN $5 THEN NULL ELSE verified_at END, method = CASE WHEN $5 THEN NULL ELSE method END WHERE id = $1`,
        [row.id, now, error, expired ? null : since, expired]);
      return { verified: !expired, method: null, error };
    }
    await this.db.query(`UPDATE domains SET last_checked_at = $2, last_error = $3 WHERE id = $1`, [row.id, now, error]);
    return { verified: false, method: null, error };
  }

  private async dnsOk(host: string, token: string, errors: string[]) {
    try {
      const recs = await (this.d.resolveTxt ?? dnsp.resolveTxt)(`_testpilot-verify.${host}`);
      if (recs.some(chunks => chunks.join('').trim() === `testpilot-verify=${token}`)) return true;
      errors.push('DNS: TXT record found but the value doesn\'t match');
    } catch (e: any) { errors.push(`DNS: no TXT record at _testpilot-verify.${host} (${e?.code ?? 'lookup failed'})`); }
    return false;
  }

  private async fileOk(host: string, token: string, errors: string[]) {
    const url = this.d.fileUrl?.(host) ?? `https://${host}${VERIFY_PATH}`;
    try {
      // allowPrivate:false always: verification must never reach internal addresses. No redirects. 1 KB max. 10 s.
      const res = await guardedFetch(url, { method: 'GET', signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'TestPilot-Verify/1.0' } },
        { ...this.d.guard, allowPrivate: false }, 0, 1024);
      if (res.status !== 200) { errors.push(`File: ${url} answered ${res.status}`); return false; }
      if (res.headers.get('x-testpilot-truncated')) { errors.push('File: too large (must contain only the token)'); return false; }
      if ((await res.text()).trim() === token) return true;
      errors.push('File: found, but it doesn\'t contain the token');
    } catch (e: any) { errors.push(`File: ${url} could not be fetched (${String(e?.message ?? e).slice(0, 150)})`); }
    return false;
  }

  /** The org's verified hosts (for API runs: which hosts besides the target may be called). */
  async verifiedHosts(orgId: string): Promise<Array<{ host: string; includeSubdomains: boolean }>> {
    return (await this.db.query(`SELECT host, include_subdomains FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL AND failing_since IS NULL AND last_checked_at > $2`, [orgId, new Date(this.now().getTime() - 25 * 3_600_000)])).rows.map(r => ({ host: r.host, includeSubdomains: r.include_subdomains }));
  }

  /**
   * May this org run ACTIVE tests on this URL? Exact host, or a subdomain of a domain verified with include_subdomains.
   * Re-checks first if the last check is over an hour old. Never throws.
   */
  async approvedForActive(orgId: string, url: string): Promise<boolean> {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
      const rows = (await this.db.query(`SELECT id, host, include_subdomains, token, verified_at, failing_since, last_checked_at FROM domains
        WHERE org_id = $1 AND verified_at IS NOT NULL AND (host = $2 OR (include_subdomains AND right($2, length(host) + 1) = '.' || host))`, [orgId, host])).rows;
      for (const r of rows) {
        if (!r.last_checked_at || this.now().getTime() - r.last_checked_at.getTime() > FRESH_FOR_ACTIVE_MS) {
          const c = await this.check(r).catch(() => ({ verified: !!r.verified_at })); // rate-limited -> keep current state
          if (c.verified) return true;
        } else return true;
      }
      return false;
    } catch { return false; }
  }

  /** Daily re-check of verified domains (call from a scheduler). Returns how many were checked. */
  async recheckDue(limit = 100): Promise<number> {
    const due = (await this.db.query(`SELECT id, host, include_subdomains, token, verified_at, failing_since FROM domains
      WHERE verified_at IS NOT NULL AND (last_checked_at IS NULL OR last_checked_at < $1) ORDER BY last_checked_at NULLS FIRST LIMIT $2`,
      [new Date(this.now().getTime() - RECHECK_EVERY_MS), limit])).rows;
    for (const r of due) await this.check(r).catch(e => console.error(`[testpilot] re-check of ${r.host} failed: ${e?.message ?? e}`));
    return due.length;
  }
}
