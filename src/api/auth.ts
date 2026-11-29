import { createHash, timingSafeEqual } from 'node:crypto';

export interface ServerAuth { key: string | null; host: string; insecureLocal: boolean; /** tenant name -> key */ tenants: Map<string, string>; }

/**
 * Decides how the API server is protected.
 * - TESTPILOT_API_KEY set  -> key required on every request, listens on HOST (default 0.0.0.0)
 * - --insecure-local       -> no key, but forced to 127.0.0.1 so nothing outside this machine can reach it
 * - neither                -> throws: the server must not start open
 */
export function resolveServerAuth(env: NodeJS.ProcessEnv, argv: string[]): ServerAuth {
  const key = env.TESTPILOT_API_KEY?.trim() || null;
  const insecureLocal = argv.includes('--insecure-local');
  // Multi-tenant: TESTPILOT_API_KEYS="acme=<key>,globex=<key>". Each tenant only ever sees its own runs.
  const tenants = new Map<string, string>();
  for (const pair of (env.TESTPILOT_API_KEYS ?? '').split(',').map(x => x.trim()).filter(Boolean)) {
    const m = pair.match(/^([a-z0-9][a-z0-9_-]{0,40})=(.+)$/i);
    if (!m) throw new Error(`TESTPILOT_API_KEYS entry "${pair.split('=')[0]}=..." must look like tenant=key`);
    if (tenants.has(m[1])) throw new Error(`duplicate tenant ${m[1]}`);
    tenants.set(m[1], m[2]);
  }
  if (key) tenants.set('default', key);
  for (const [t, k] of tenants) {
    const weak = keyWeakness(k);
    if (weak) throw new Error(`API key for tenant "${t}" is too weak (${weak}). Generate one with: openssl rand -hex 32`);
  }
  if (new Set(tenants.values()).size !== tenants.size) throw new Error('two tenants share the same API key');
  if (tenants.size) return { key: key ?? [...tenants.values()][0], host: env.HOST ?? '0.0.0.0', insecureLocal: false, tenants };
  if (insecureLocal) return { key: null, host: '127.0.0.1', insecureLocal: true, tenants };
  throw new Error('Refusing to start: set TESTPILOT_API_KEY, or pass --insecure-local for local development (binds to 127.0.0.1 only)');
}

/** Constant-time comparison (hashing first so different lengths don't leak through timing). */
/** Which tenant does this key belong to? Compares against EVERY key in constant time (no early exit). */
export function tenantForKey(given: unknown, tenants: Map<string, string>): string | null {
  let found: string | null = null;
  for (const [t, k] of tenants) if (keyMatches(given, k) && found === null) found = t;
  return found;
}

export function keyMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || !given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

const COMMON = /pass(word)?|secret|changeme|admin|qwerty|letmein|welcome|123456|abcdef|testpilot|apikey|default/i;
/** Why a key is weak, or null. Needs 32+ chars, real randomness (entropy, variety), no common words or repeats. */
export function keyWeakness(key: string): string | null {
  if (key.length < 32) return 'shorter than 32 characters';
  const freq: Record<string, number> = {}; for (const c of key) freq[c] = (freq[c] ?? 0) + 1;
  const bits = -Object.values(freq).reduce((a, n) => a + (n / key.length) * Math.log2(n / key.length), 0);
  // Random 64-hex keys: entropy >= 3.42 bits/char and >= 12 distinct chars in 200k samples; thresholds sit safely below that.
  if (Object.keys(freq).length < 10 || bits < 3.2) return 'not random enough';
  // Patterns only count when they make up a big part of the key: a genuinely random key can contain "4567" or "abcd" by chance.
  const covered = (re: RegExp) => [...key.matchAll(re)].reduce((n, m) => n + m[0].length, 0) / key.length;
  if (covered(new RegExp(COMMON.source, 'gi')) >= 0.25) return 'mostly common words';
  if (covered(/(.{2,8})\1{2,}/g) >= 0.25) return 'mostly a repeated pattern';
  if (covered(/(?:0123|1234|2345|3456|4567|5678|6789|7890|abcd|bcde|cdef|defg|qwer|asdf|zxcv)+/gi) >= 0.25) return 'mostly sequences';
  return null;
}

/**
 * Failed-key limiter. Per IP: more than 10 failures in a minute -> that IP gets 429 for 15 minutes (keys aren't even
 * checked while blocked). Globally: more than 300 failures a minute -> every failing request gets 429 for a minute
 * (slows down guessing spread across many IPs).
 */
export class AuthLimiter {
  private fails = new Map<string, number[]>();
  private blockedUntil = new Map<string, number>();
  private global: number[] = [];
  private globalBlockedUntil = 0;
  constructor(private perIp = 10, private windowMs = 60_000, private blockMs = 15 * 60_000, private globalMax = 300, private now = () => Date.now()) {}

  isBlocked(ip: string) { return (this.blockedUntil.get(ip) ?? 0) > this.now(); }
  globalBlocked() { return this.globalBlockedUntil > this.now(); }

  /** Records a failure; returns true if the caller should now get 429. */
  fail(ip: string): boolean {
    const t = this.now();
    const list = (this.fails.get(ip) ?? []).filter(x => x > t - this.windowMs); list.push(t); this.fails.set(ip, list);
    this.global = this.global.filter(x => x > t - this.windowMs); this.global.push(t);
    if (this.global.length > this.globalMax) this.globalBlockedUntil = t + this.windowMs;
    if (list.length > this.perIp) { this.blockedUntil.set(ip, t + this.blockMs); this.fails.delete(ip); return true; }
    if (this.fails.size > 10_000) this.fails.clear(); // memory bound under IP-spray
    return this.globalBlocked();
  }
}
