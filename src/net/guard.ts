import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { getDomain } from 'tldts';

/**
 * SSRF guard. Every URL the engine touches (run URL, login URL, links, redirects, sub-resources,
 * API replays) goes through here. Only http/https; hosts must resolve to public IPs unless allowPrivate.
 */
export class UrlBlockedError extends Error { constructor(public url: string, reason: string) { super(`Blocked URL ${url}: ${reason}`); } }

export interface GuardOptions {
  /** Cloud metadata endpoints (169.254.169.254, fd00:ec2::254, metadata.google.internal) stay blocked even with allowPrivate unless this is set. */
  allowMetadata?: boolean;
  allowPrivate?: boolean;
  lookupFn?: (host: string) => Promise<string[]>;
  /** Test hook: IPs to treat as public (e.g. a fake 'public' server on 127.0.0.2). Never set in production. */
  treatAsPublic?: string[];
}

const V4_BLOCKED: Array<[string, number, string]> = [
  ['0.0.0.0', 8, 'this-network'], ['10.0.0.0', 8, 'private'], ['100.64.0.0', 10, 'carrier-grade NAT'],
  ['127.0.0.0', 8, 'loopback'], ['169.254.0.0', 16, 'link-local / cloud metadata'], ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'IETF reserved'], ['192.0.2.0', 24, 'documentation'], ['192.88.99.0', 24, '6to4 relay'],
  ['192.168.0.0', 16, 'private'], ['198.18.0.0', 15, 'benchmarking'], ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'], ['224.0.0.0', 4, 'multicast'], ['240.0.0.0', 4, 'reserved/broadcast'],
];

const v4ToInt = (ip: string) => ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;

function v4Reason(ip: string): string | null {
  const n = v4ToInt(ip);
  for (const [base, bits, why] of V4_BLOCKED) {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if ((n & mask) === (v4ToInt(base) & mask)) return why;
  }
  return null;
}

/** Expands an IPv6 string to 8 hextets. */
function v6Hextets(ip: string): number[] {
  let s = ip.toLowerCase().split('%')[0];
  const v4tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) { const n = v4ToInt(v4tail[1]); s = s.slice(0, -v4tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`; }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [], t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = s.includes('::') ? Array(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map(x => parseInt(x || '0', 16));
}

/** Returns why an IP is blocked, or null if it is public. */
export function blockedIpReason(ip: string): string | null {
  const fam = isIP(ip);
  if (fam === 4) return v4Reason(ip);
  if (fam !== 6) return 'not an IP';
  const h = v6Hextets(ip);
  const embedded4 = () => [h[6] >> 8, h[6] & 255, h[7] >> 8, h[7] & 255].join('.');
  if (h.every(x => x === 0)) return 'unspecified';
  if (h.slice(0, 7).every(x => x === 0) && h[7] === 1) return 'loopback';
  if (h.slice(0, 5).every(x => x === 0) && h[5] === 0xffff) return v4Reason(embedded4()) && `IPv4-mapped ${v4Reason(embedded4())}`; // ::ffff:a.b.c.d
  if (h.slice(0, 6).every(x => x === 0)) return 'IPv4-compatible (deprecated)';                                                  // ::a.b.c.d
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0x0001) return 'NAT64 local-use (64:ff9b:1::/48)';
  if (h[0] === 0x64 && h[1] === 0xff9b) return v4Reason(embedded4()) && `NAT64 ${v4Reason(embedded4())}`;                       // 64:ff9b::/96
  if (h[0] === 0x2002) { const v4 = [h[1] >> 8, h[1] & 255, h[2] >> 8, h[2] & 255].join('.'); return v4Reason(v4) && `6to4 ${v4Reason(v4)}`; }
  if ((h[0] & 0xfe00) === 0xfc00) return 'unique-local (private)';
  if ((h[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((h[0] & 0xffc0) === 0xfec0) return 'site-local (deprecated)';
  if ((h[0] & 0xff00) === 0xff00) return 'multicast';
  if (h[0] === 0x2001 && h[1] === 0x0db8) return 'documentation';
  if (h[0] === 0x2001 && h[1] === 0x0000) return 'Teredo tunnel';
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return 'discard-only';
  if (h[0] === 0x2001 && (h[1] & 0xfff0) === 0x0010) return 'ORCHID';
  return null;
}

/** Cloud metadata hosts / addresses (AWS, GCP, Azure, Alibaba, Oracle...): link-local 169.254.0.0/16 and fe80::/10, AWS IPv6 fd00:ec2::254. */
/** Cloud metadata / host-agent HOSTNAMES. */
const METADATA_NAMES = /^(metadata|metadata\.google\.internal|instance-data|instance-data\.ec2\.internal|metadata\.azure\.com|metadata\.tencentyun\.com|metadata\.platformequinix\.com)\.?$/i;

/**
 * Cloud metadata / host-agent ADDRESSES, blocked in EVERY mode (strict and private), whatever encoding is used.
 *  - 169.254.0.0/16: AWS, GCP, Azure IMDS, DigitalOcean, Oracle, Hetzner, OpenStack, Tencent (169.254.0.23), AWS ECS (169.254.170.2)...
 *  - 168.63.129.16: Azure WireServer / host agent (VM configuration and certificates). Note: a PUBLIC-range address.
 *  - 100.100.100.200: Alibaba Cloud metadata (inside carrier-grade NAT space).
 *  - 192.0.0.192: Oracle Cloud legacy metadata.
 *  - IPv6: fe80::/10 link-local, fd00:ec2::254 (AWS), fd20:ce::254 (GCP).
 */
const METADATA_V4_EXACT = new Set(['168.63.129.16', '100.100.100.200', '192.0.0.192']);
function metadataV4(ip: string): string | null {
  if (/^169\.254\./.test(ip)) return 'link-local / cloud metadata';
  if (METADATA_V4_EXACT.has(ip)) return 'cloud metadata / host agent';
  return null;
}
/** IPv4 hidden inside an IPv6 address (mapped, compatible, NAT64, 6to4), or null. */
function embeddedV4(h: number[]): string | null {
  const q = (a: number, b: number) => [a >> 8, a & 255, b >> 8, b & 255].join('.');
  if (h.slice(0, 5).every(x => x === 0) && (h[5] === 0xffff || h[5] === 0)) return q(h[6], h[7]);   // ::ffff:a.b.c.d, ::a.b.c.d
  if (h[0] === 0x64 && h[1] === 0xff9b) return q(h[6], h[7]);                                       // 64:ff9b::/96 and 64:ff9b:1::/48
  if (h[0] === 0x2002) return q(h[1], h[2]);                                                        // 2002:aabb:ccdd::/48 (6to4)
  return null;
}
export function metadataReason(ip: string): string | null {
  try {
    const fam = isIP(ip);
    if (fam === 4) return metadataV4(ip);
    if (fam !== 6) return null;
    const h = v6Hextets(ip);
    if ((h[0] & 0xffc0) === 0xfe80) return 'IPv6 link-local';
    if (h[0] === 0xfd00 && h[1] === 0x0ec2) return 'AWS IPv6 metadata';
    if (h[0] === 0xfd20 && h[1] === 0x00ce) return 'GCP IPv6 metadata';
    const v4 = embeddedV4(h);
    return v4 ? metadataV4(v4) && `${metadataV4(v4)} (inside an IPv6 address)` : null;
  } catch { return 'unparseable address'; } // fail closed
}

/**
 * Is the site under test DEFINITELY private (localhost, LAN...)? Only true when the name resolves AND every address is
 * private. A failed lookup, a mixed public/private answer, or any error counts as PUBLIC (then private addresses stay
 * blocked for the run). Never throws.
 */
export async function isPrivateTarget(url: string, opts: GuardOptions = {}): Promise<boolean> {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (/^(localhost|.+\.localhost)\.?$/.test(host)) return true;
    let ips: string[];
    if (isIP(host)) ips = [host];
    else ips = await (opts.lookupFn ?? defaultLookup)(host);
    if (!ips.length) return false;
    return ips.every(ip => !opts.treatAsPublic?.includes(ip) && blockedIpReason(ip) !== null && !metadataReason(ip));
  } catch {
    return false;
  }
}

const BLOCKED_NAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata|metadata\.google\.internal|instance-data)\.?$/i;

const defaultLookup = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map(a => a.address);

/** Validates a URL. Throws UrlBlockedError, returns the resolved IPs when allowed. */
export async function assertUrlAllowed(raw: string, opts: GuardOptions = {}): Promise<string[]> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UrlBlockedError(raw, 'invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UrlBlockedError(raw, `scheme ${u.protocol} not allowed (http/https only)`);
  if (u.username || u.password) throw new UrlBlockedError(raw, 'credentials in URL not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!opts.allowPrivate && BLOCKED_NAMES.test(host)) throw new UrlBlockedError(raw, `internal hostname ${host}`);
  if (!opts.allowMetadata && METADATA_NAMES.test(host)) throw new UrlBlockedError(raw, `cloud metadata hostname ${host}`);
  let ips: string[];
  if (isIP(host)) ips = [host];
  else {
    try { ips = await (opts.lookupFn ?? defaultLookup)(host); }
    catch { throw new UrlBlockedError(raw, `cannot resolve ${host}`); }
    if (!ips.length) throw new UrlBlockedError(raw, `cannot resolve ${host}`);
  }
  // Cloud metadata / host agents: blocked in EVERY mode (strict and private), never overridable by treatAsPublic.
  if (!opts.allowMetadata) for (const ip of ips) { const m = metadataReason(ip); if (m) throw new UrlBlockedError(raw, `${host} -> ${ip} is ${m}`); }
  if (opts.allowPrivate) return ips;
  for (const ip of ips) {   // ALL records must be public (stops "one public + one private A record" tricks)
    if (opts.treatAsPublic?.includes(ip)) continue;
    const why = blockedIpReason(ip);
    if (why) throw new UrlBlockedError(raw, `${host} -> ${ip} is ${why}`);
  }
  return ips;
}

/** Caches decisions per origin for the lifetime of one run (browser sub-resources hit the same hosts a lot). */
export function makeGuard(opts: GuardOptions = {}) {
  const cache = new Map<string, Promise<string | null>>();
  return async (url: string): Promise<string | null> => {
    let key: string;
    try { const u = new URL(url); key = u.protocol + '//' + u.host; if (!/^https?:$/.test(u.protocol)) key = url; } catch { key = url; }
    if (!cache.has(key)) cache.set(key, assertUrlAllowed(url, opts).then(() => null, (e: Error) => e.message));
    const verdict = await cache.get(key)!;
    return verdict;
  };
}

/** An undici dispatcher whose DNS lookup always returns `ip`, so the connection goes to the address we validated. */
function pinnedAgent(ip: string) {
  const family = isIP(ip);
  return new Agent({
    connect: {
      lookup: (_host: string, opts: any, cb: any) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        return opts?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family);
      },
    },
  });
}

/**
 * fetch() that refuses blocked URLs, never auto-follows redirects (each hop is re-checked), and connects
 * to the exact IP that was validated (no second DNS lookup, so DNS rebinding can't swap in an internal IP).
 */
export const MAX_REPLAY_BYTES = 1024 * 1024;

/** Reads at most `max` bytes of a body, then cancels the stream (a hostile server can't exhaust memory). */
async function readCapped(res: { body: any }, max: number): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!res.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Buffer[] = []; let size = 0; let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const b = Buffer.from(value);
    if (size + b.length > max) { chunks.push(b.subarray(0, max - size)); size = max; truncated = true; await reader.cancel().catch(() => {}); break; }
    chunks.push(b); size += b.length;
  }
  return { buf: Buffer.concat(chunks, size), truncated };
}

export async function guardedFetch(url: string, init: RequestInit, opts: GuardOptions = {}, maxRedirects = 3, maxBytes = MAX_REPLAY_BYTES): Promise<Response> {
  let current = url;
  for (let i = 0; ; i++) {
    const ips = await assertUrlAllowed(current, opts);
    const agent = pinnedAgent(ips[0]);
    try {
      const res = await undiciFetch(current, { ...(init as any), redirect: 'manual', dispatcher: agent }) as unknown as Response;
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc && i < maxRedirects) {
        await readCapped(res as any, 0).catch(() => {});
        current = new URL(loc, current).href;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && init.method && init.method !== 'GET')) init = { ...init, method: 'GET', body: undefined };
        continue;
      }
      const { buf, truncated } = await readCapped(res as any, maxBytes); // never more than maxBytes in memory
      const headers = new Headers(res.headers as any);
      if (truncated) headers.set('x-testpilot-truncated', String(maxBytes));
      return new Response(res.status === 204 || res.status === 304 ? null : new Uint8Array(buf), { status: res.status, statusText: res.statusText, headers });
    } finally { agent.close().catch(() => {}); }
  }
}

/** Exact origin comparison (scheme + host + port). Never use string prefixes: 'https://a.com' is a prefix of 'https://a.com.evil.io'. */
export function sameOrigin(a: string, b: string): boolean {
  try { const x = new URL(a).origin; return x !== 'null' && x === new URL(b).origin; } catch { return false; }
}

/** Matches an origin pattern: "https://api.example.com" (exact) or "*.example.com" / "https://*.example.com" (any subdomain, any port unless given). */
export function originMatches(url: string, pattern: string): boolean {
  let u: URL; try { u = new URL(url); } catch { return false; }
  const m = pattern.trim().match(/^(?:(https?):\/\/)?\*\.([^/:]+)(?::(\d+))?\/?$/i);
  if (m) {
    const [, scheme, base, port] = m;
    if (scheme && u.protocol !== scheme.toLowerCase() + ':') return false;
    if (port && u.port !== port) return false;
    const h = u.hostname.toLowerCase(), b = base.toLowerCase();
    return h === b || h.endsWith('.' + b);
  }
  return sameOrigin(url, pattern);
}

export class ConfigError extends Error {}

/** Rejects apiOrigins that would put strangers in scope: wildcards over a public suffix (*.com, *.co.in, *.github.io), paths, junk. */
export function validateApiOrigins(list: string[]): string[] {
  for (const raw of list) {
    const p = raw.trim();
    const m = p.match(/^(?:(https?):\/\/)?\*\.([^/:?#]+)(?::(\d+))?(\/[^]*)?$/i);
    if (m) {
      if (m[4] && m[4] !== '/') throw new ConfigError(`apiOrigins "${p}": origins can't contain a path (use "${p.replace(m[4], '')}")`);
      if (!getDomain(m[2], { allowPrivateDomains: true })) throw new ConfigError(`apiOrigins "${p}": "*.${m[2]}" covers a whole public suffix (every site under .${m[2]}); use your own domain, e.g. "*.yourcompany.${m[2]}"`);
      continue;
    }
    let u: URL;
    try { u = new URL(p); } catch { throw new ConfigError(`apiOrigins "${p}": not a valid origin (e.g. https://api.example.com or *.example.com)`); }
    if (!/^https?:$/.test(u.protocol)) throw new ConfigError(`apiOrigins "${p}": only http/https`);
    if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw new ConfigError(`apiOrigins "${p}": origins can't contain a path or query (use "${u.origin}")`);
  }
  return list;
}

/**
 * Is `url` part of the app under test? Exact origin, or an origin the user listed in apiOrigins.
 * Sibling subdomains are NOT automatic: on shared platforms (zendesk.com, atlassian.net, ...) a sibling is
 * another company. localhost/IPs: same host on any port (local dev setups).
 */
export function isAppUrl(url: string, appUrl: string, extraOrigins: string[] = []): boolean {
  let u: URL, a: URL;
  try { u = new URL(url); a = new URL(appUrl); } catch { return false; }
  if (u.origin === 'null' || !/^https?:$/.test(u.protocol)) return false;
  if (u.origin === a.origin) return true;
  if (extraOrigins.some(o => originMatches(url, o))) return true;
  // Any-port rule ONLY for loopback (local dev). Public IPs are often shared hosting: other ports = other people's services.
  const local = (h: string) => { const x = h.replace(/^\[|\]$/g, ''); return x === 'localhost' || /^127\./.test(x) || x === '::1'; };
  return local(a.hostname) && u.hostname === a.hostname;
}

/** Origins the app talked to that share its registered domain but are NOT in scope; reported so nothing is skipped silently. */
export function untestedSiblings(urls: string[], appUrl: string, extraOrigins: string[] = []): string[] {
  let da: string | null;
  try { da = getDomain(new URL(appUrl).hostname, { allowPrivateDomains: true }); } catch { return []; }
  if (!da) return [];
  const out = new Set<string>();
  for (const x of urls) {
    try {
      const u = new URL(x);
      if (!isAppUrl(x, appUrl, extraOrigins) && getDomain(u.hostname, { allowPrivateDomains: true }) === da) out.add(u.origin);
    } catch {}
  }
  return [...out];
}
