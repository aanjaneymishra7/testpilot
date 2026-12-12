/**
 * The ONE way API tests talk to a customer's API. Every request passes these rules, in this order:
 *  1. host: only the run's target host or a host the caller approved (verified domain); spec "servers" are never trusted
 *  2. method policy: read-only mode = GET/HEAD only, and no GET that looks like a write (/delete, ?_method=DELETE...);
 *     DELETE needs allowDelete even in active mode
 *  3. budget: at most maxRequests per run
 *  4. pace: at most perHostRps requests per second per host
 *  5. SSRF guard (Phase 1): public addresses only, IP pinned; redirects are NOT followed (reported instead);
 *     response bodies capped AFTER decompression (no gzip bombs); per-request timeout
 * Evidence (what we sent / got) is redacted: identities' secrets, auth headers, cookies, token-looking strings.
 */
import { guardedFetch, type GuardOptions } from '../net/guard.js';
import { urlLooksDangerous } from '../engine/safety.js';
import { redactUrl, scrubPatterns, redactBody } from '../engine/redact.js';
import type { ApiRequest } from './examples.js';

export interface Identity { name: string; kind: 'bearer' | 'header' | 'basic' | 'cookie' | 'none' | 'login' | 'oauth2'; value?: string; header?: string; }
export interface ClientOptions {
  targetUrl: string;
  isApprovedHost?: (host: string) => boolean;     // verified domains of the org
  mode: 'read-only' | 'active';
  allowDelete?: boolean;
  maxRequests?: number; perHostRps?: number; timeoutMs?: number; maxBodyBytes?: number; evidenceBytes?: number;
  guard?: GuardOptions;
  /** private addresses reachable (SCOPE-20: only when the server allows it and the API under test is itself private) */
  allowPrivate?: boolean;
}
export interface ApiResponse { ok: true; status: number; headers: Record<string, string>; body: string; truncated: boolean; ms: number; }
export interface Blocked { ok: false; reason: 'host_not_allowed' | 'read_only' | 'delete_not_allowed' | 'budget_exhausted' | 'blocked_address' | 'timeout' | 'network_error'; detail: string; }
export interface Evidence { request: { method: string; url: string; headers: Record<string, string>; body?: string; identity: string }; response?: { status: number; headers: Record<string, string>; body: string; ms: number }; }

const SAFE = new Set(['GET', 'HEAD']);
const DELETE_SET = new Set(['delete', 'destroy', 'remove', 'purge', 'erase', 'wipe', 'drop', 'truncate', 'deactivate']);
/** Splits into words (camelCase, snake_case, kebab, paths, query) and looks for delete-like verbs: "DeleteItem", "remove_user"... */
const DELETE_WORDS = { test: (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).some(w => DELETE_SET.has(w)) };
/** Decodes %XX repeatedly (double/triple encoding) so disguised words are seen. */
function fullyDecoded(s: string) { let cur = s; for (let i = 0; i < 4; i++) { let next: string; try { next = decodeURIComponent(cur); } catch { next = cur.replace(/%([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))); } if (next === cur) break; cur = next; } return cur; }
/** Linear scan (no backtracking regex over the whole body): each "_method" is checked within a short window after it. */
function bodyOverridesToDelete(body: string): boolean {
  const b = fullyDecoded(body).slice(0, 100_000).toLowerCase();
  for (let i = b.indexOf('_method'); i !== -1; i = b.indexOf('_method', i + 7)) {
    const win = b.slice(i + 7, i + 7 + 40);
    if (/^["']?\s{0,5}[:=]\s{0,5}["']?[^&"',}]{0,20}delete/.test(win)) return true;
  }
  return false;
}
/** The method this request really asks the server for (override headers / _method parameters included). */
function effectiveMethod(method: string, url: string, headers: Record<string, string>, body?: string): string {
  // _method in a form or JSON body (Rails/Laravel honour these) — round 15
  if (body && bodyOverridesToDelete(body)) return 'DELETE';
  // Any override value that MENTIONS delete counts as a delete ("DELETE, GET", " delete ", "DELETE;x"...): servers differ in how they parse it.
  for (const [k, v] of Object.entries(headers)) if (/^x-(http-)?method(-override)?$/i.test(k)) {
    const val = fullyDecoded(String(v));
    if (/delete/i.test(val)) return 'DELETE';
    const first = val.trim().split(/[\s,;]+/)[0]; if (/^[a-z]+$/i.test(first)) return first.toUpperCase();
  }
  const d = fullyDecoded(url);
  const all = [...d.matchAll(/[?&;]_method=([^&;#]*)/gi)].map(m => m[1]);
  if (all.some(v => /delete/i.test(v))) return 'DELETE';
  const first = all[0]?.trim().split(/[\s,;]+/)[0]; return first && /^[a-z]+$/i.test(first) ? first.toUpperCase() : method.toUpperCase();
}
const KEEP_RESPONSE_HEADERS = /^(content-type|content-length|location|www-authenticate|access-control-[a-z-]+|x-ratelimit-[a-z-]+|ratelimit[a-z-]*|retry-after|strict-transport-security|x-frame-options|x-content-type-options|content-security-policy|server|x-powered-by|cache-control|set-cookie)$/i;

export class ApiClient {
  readonly targetHost: string;
  sent = 0;
  private secrets: string[] = [];
  private nextSlot = new Map<string, number>();
  constructor(private o: ClientOptions) {
    this.targetHost = new URL(o.targetUrl).hostname.toLowerCase();
  }
  /** Registers secret values that must never appear in evidence. */
  addSecrets(...vals: Array<string | undefined>) { for (const v of vals) if (v && v.length >= 4 && !this.secrets.includes(v)) this.secrets.push(v); this.secrets.sort((a, b) => b.length - a.length); }

  hostAllowed(host: string) { const h = host.toLowerCase().replace(/\.$/, ''); return h === this.targetHost || !!this.o.isApprovedHost?.(h); }

  private policy(req: ApiRequest): Blocked | null {
    let u: URL; try { u = new URL(req.url); } catch { return { ok: false, reason: 'host_not_allowed', detail: 'invalid URL' }; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'host_not_allowed', detail: u.protocol };
    if (!this.hostAllowed(u.hostname)) return { ok: false, reason: 'host_not_allowed', detail: `${u.hostname} is not the target or a verified domain` };
    const m = req.method.toUpperCase();
    const decoded = fullyDecoded(req.url);
    const eff = effectiveMethod(m, req.url, req.headers, req.body);
    if (this.o.mode === 'read-only' && (!SAFE.has(m) || eff !== m || urlLooksDangerous(req.url, req.headers) || urlLooksDangerous(decoded, req.headers))) return { ok: false, reason: 'read_only', detail: `${m} ${u.pathname} needs active mode on a verified domain` };
    // DELETE never without allowDelete: real DELETEs, any method overridden to DELETE, and delete-looking URLs (decoded)
    if (!this.o.allowDelete && (m === 'DELETE' || eff === 'DELETE' || (SAFE.has(m) && DELETE_WORDS.test(new URL(decoded, 'http://x').pathname + ' ' + new URL(decoded, 'http://x').search))))
      return { ok: false, reason: 'delete_not_allowed', detail: 'deleting needs the allowDelete option' };
    if (this.sent >= (this.o.maxRequests ?? 2000)) return { ok: false, reason: 'budget_exhausted', detail: `request budget (${this.o.maxRequests ?? 2000}) used up` };
    return null;
  }

  private async pace(host: string) {
    const gap = 1000 / (this.o.perHostRps ?? 10);
    const now = Date.now(); const slot = Math.max(now, this.nextSlot.get(host) ?? 0);
    this.nextSlot.set(host, slot + gap);
    if (slot > now) await new Promise(r => setTimeout(r, slot - now));
  }

  static authHeaders(id?: Identity): Record<string, string> {
    if (!id || id.kind === 'none' || !id.value) return {};
    if (/[\r\n]/.test(id.value)) return {};                                  // no header injection
    if (id.kind === 'bearer') return { authorization: `Bearer ${id.value}` };
    if (id.kind === 'basic') return { authorization: `Basic ${Buffer.from(id.value).toString('base64')}` };
    if (id.kind === 'cookie') return { cookie: id.value };
    if (id.kind === 'header' && id.header && /^[A-Za-z0-9-]{1,100}$/.test(id.header) && !/^(host|content-length|transfer-encoding|connection)$/i.test(id.header)) return { [id.header.toLowerCase()]: id.value };
    return {};
  }

  async send(req: ApiRequest, identity?: Identity): Promise<{ result: ApiResponse | Blocked; evidence: Evidence }> {
    this.addSecrets(identity?.value);                                          // an identity's secret never reaches evidence
    if (identity?.kind === 'basic' && identity.value) this.addSecrets(Buffer.from(identity.value).toString('base64'), identity.value.slice(identity.value.indexOf(':') + 1));
    if (identity?.kind === 'cookie' && identity.value) this.addSecrets(...identity.value.split(';').map(p => p.slice(p.indexOf('=') + 1).trim()));
    const headers = { ...req.headers, ...ApiClient.authHeaders(identity) };
    const evidence: Evidence = { request: { method: req.method, url: this.redact(redactUrl(req.url)), headers: this.redactHeaders(headers), body: req.body ? this.redact(redactBody(req.body)!).slice(0, this.o.evidenceBytes ?? 4096) : undefined, identity: identity?.name ?? 'anonymous' } };
    const blocked = this.policy({ ...req, headers });
    if (blocked) return { result: blocked, evidence };
    this.sent++;
    const host = new URL(req.url).hostname;
    await this.pace(host);
    const t0 = performance.now();
    try {
      const res = await guardedFetch(req.url, { method: req.method, headers, body: req.body, signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000) },
        { ...this.o.guard, allowPrivate: !!this.o.allowPrivate }, 0, this.o.maxBodyBytes ?? 1024 * 1024);
      const body = req.method === 'HEAD' ? '' : await res.text();
      const h: Record<string, string> = {}; res.headers.forEach((v, k) => { h[k] = v; });
      const r: ApiResponse = { ok: true, status: res.status, headers: h, body, truncated: !!h['x-testpilot-truncated'], ms: Math.round(performance.now() - t0) };
      evidence.response = { status: r.status, headers: this.redactHeaders(Object.fromEntries(Object.entries(h).filter(([k]) => KEEP_RESPONSE_HEADERS.test(k)))), body: this.redact(redactBody(body)!).slice(0, this.o.evidenceBytes ?? 4096), ms: r.ms };   // redact FIRST, then cut
      return { result: r, evidence };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const reason: Blocked['reason'] = /Blocked URL/.test(msg) ? 'blocked_address' : e?.name === 'TimeoutError' || /aborted|timeout/i.test(msg) ? 'timeout' : 'network_error';
      return { result: { ok: false, reason, detail: this.redact(msg.slice(0, 300)) }, evidence };
    }
  }

  redact(s: string) { let out = s; for (const v of this.secrets) out = out.split(v).join('[REDACTED]'); return scrubPatterns(out); }
  private redactHeaders(h: Record<string, string>) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(h)) out[k] = /^(authorization|cookie|set-cookie|x-api-key|proxy-authorization)$/i.test(k) || /token|secret|key|session/i.test(k) ? '[REDACTED]' : this.redact(String(v)).slice(0, 500);
    return out;
  }
}
