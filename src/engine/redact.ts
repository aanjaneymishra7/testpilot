import type { RunResult, CapturedRequest } from './types.js';

/**
 * Everything written to disk or returned by the API goes through here.
 * The engine keeps raw data in memory while the run is active (the OTP/API checks need it);
 * what is persisted never contains live sessions, passwords, OTPs or tokens.
 */
export const R = '[REDACTED]';

/** Any header whose NAME suggests a credential. Pattern-based: x-api-token, apikey, x-goog-api-key, x-amz-security-token, x-new-session... */
const SECRET_HEADERS = /cookie|auth|token|secret|session|passw|api[-_]?key|apikey|^key$|[-_]key$|signature|credential|csrf|xsrf|jwt|bearer|^x-amz-|^x-goog-|^x-ms-|otp|nonce|ticket|sid$/i;
const SECRET_KEYS = /pass(word|wd|code)?|^pwd$|otp|^code$|verification_?code|^pin$|token|secret|session|^sid$|api_?key|^key$|_key$|auth|credential|cvv|card|private_?key|signature|^sig$|jwt|bearer|refresh|^access|aadhaa?r|^pan(_?(no|number))?$|ssn/i;

/** CORS/caching headers mention credentials/auth in their NAME but carry no secret. */
const isSecretHeader = (k: string) => SECRET_HEADERS.test(k) && !/^access-control-|^vary$|^www-authenticate$|^content-security-policy/i.test(k);

export function redactHeaders(h: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, isSecretHeader(k) ? R : v]));
}

/** Shannon entropy in bits per character. */
const entropy = (v: string) => { const f: Record<string, number> = {}; for (const c of v) f[c] = (f[c] ?? 0) + 1; return -Object.values(f).reduce((a, n) => a + (n / v.length) * Math.log2(n / v.length), 0); };
const UUIDRE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Human-readable things we must NOT redact: slugs (words joined by -), IDs like ORD20261116123, UUIDs, plain numbers, text with spaces. */
const looksReadable = (v: string) =>
  UUIDRE.test(v) || /[\s+]/.test(v) || /^[A-Za-z]{1,6}[-_]?\d+$/.test(v) || /^\d+$/.test(v) || /^[a-z0-9]+(-[a-z0-9]+){2,}$/i.test(v) && /[a-z]{3,}-/i.test(v);
/** Token-like: long, no word structure, mixed letters/digits or high entropy. */
export const looksLikeToken = (v: string, minLen = 16) =>
  v.length >= minLen && /^[A-Za-z0-9_\-.~=]+$/.test(v) && !looksReadable(v) &&
  ((/\d/.test(v) && /[A-Za-z]/.test(v)) || (/^[0-9a-f]+$/i.test(v) && v.length >= 24) || entropy(v) >= 4);

/** Query params whose values are kept (browsing/search state). EVERYTHING else is redacted (strict mode). */
const SAFE_QUERY_KEYS = /^(page|p|per_?page|page_?size|limit|offset|start|sort|sort_?by|order|order_?by|dir|direction|q|query|search|s|keyword|lang|locale|hl|currency|category|cat|filter|view|tab|type|color|colour|size|utm_[a-z]+)$/i;
/** A slug of real words (iphone-15-pro-max, how-to-install-node22): >=2 alphabetic parts of 3+ letters that contain a vowel. */
const isWordSlug = (seg: string) => seg.split(/[-_]/).filter(p => /^[a-z]{3,}$/i.test(p) && /[aeiouy]/i.test(p)).length >= 2;
/** Path segment that may be a token: 12+ chars with a digit (unless a UUID or word slug), or long + high-entropy. */
const pathSegmentIsSecret = (seg: string) =>
  !UUIDRE.test(seg) && !isWordSlug(seg) && ((seg.length >= 12 && /\d/.test(seg)) || looksLikeToken(seg, 20));

/** Strict URL redaction: credentials, every query value not on the safe list, token-like path segments, token-like fragments. */
export function redactUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { return raw; }
  if (u.username || u.password) { u.username = ''; u.password = ''; }
  for (const [k, v] of [...u.searchParams.entries()]) {
    if (!SAFE_QUERY_KEYS.test(k) || SECRET_KEYS.test(k) || looksLikeToken(v.replace(/\s/g, '+'))) u.searchParams.set(k, R);
  }
  u.pathname = u.pathname.split('/').map(seg => { let d = seg; try { d = decodeURIComponent(seg); } catch {} return pathSegmentIsSecret(d) ? R : seg; }).join('/');
  if (u.hash) { const h = u.hash.slice(1); if (/[=&]/.test(h) || /token|code|session/i.test(h) || (h.length >= 12 && /\d/.test(h)) || looksLikeToken(h)) u.hash = '#' + R; }
  return u.href.replace(/%5BREDACTED%5D/g, R);
}

function redactJsonValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactJsonValue);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEYS.test(k) && x !== null && typeof x !== 'object' ? R : redactJsonValue(x)]));
  return v;
}

/** Redacts secret fields in JSON or form-encoded bodies; leaves other text alone (literal secrets are scrubbed separately). */
export function redactBody(body?: string): string | undefined {
  if (body == null) return body;
  try { return JSON.stringify(redactJsonValue(JSON.parse(body))); } catch {}
  if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(body.trim())) {
    return body.split('&').map(p => { const [k, ...v] = p.split('='); let dk = k; try { dk = decodeURIComponent(k); } catch {} return SECRET_KEYS.test(dk) ? `${k}=${R}` : [k, ...v].join('='); }).join('&');
  }
  return body;
}

/** 12+ chars mixing letters and digits: typical of tokens, not of normal words or numbers. */
const looksRandom = (v: string) => v.length >= 12 && /\d/.test(v) && /[A-Za-z]/.test(v) && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v);

const luhn = (d: string) => { let sum = 0; for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; } return sum % 10 === 0; };

/** HIGH-CONFIDENCE secret formats only (low false positives). Everything else is handled by not storing raw bodies. */
export function scrubPatterns(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:@\/'"<>]*):([^\s@\/'"<>]+)@/gi, (_m, sch, user) => `${sch}${user}:${R}@`) // postgres://u:PW@, redis://:PW@ ...
    .replace(/"([^"\\]{1,60})"(\s*:\s*)"((?:[^"\\]|\\.)*)("|$)/g, (m, k, sep, v, end) => SECRET_KEYS.test(k) && v !== R ? `"${k}"${sep}"${R}${end}` : m) // "refresh_token": "..." (also in cut-off JSON)
    .replace(/https?:\/\/[^\s"'<>]+/g, u => redactUrl(u))                                                       // URLs inside free text
    .replace(/\b(password|passwd|pwd|pass|secret|api[_-]?key|access[_-]?key|client[_-]?secret|token)(\s*[=:]\s*)(["']?)(?!\[REDACTED\])[^\s"'&,;)<>]+/gi, `$1$2$3${R}`) // password=..., token: ...
    .replace(/eyJ[A-Za-z0-9_-]{5,}(?:\.|%2E)[A-Za-z0-9_-]{5,}(?:\.|%2E)[A-Za-z0-9_-]*/gi, R)                      // JWT (plain or URL-encoded)
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${R}`)                                  // auth schemes
    .replace(/\b(?:sk|pk|rk|rt|ak|whsec|ghp|gho|ghs|ghu|glpat|xox[abpors])[_-][A-Za-z0-9_-]{8,}/g, R)            // vendor-prefixed keys
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, R)                                                             // AWS access keys
    .replace(/\b[A-Z]{3}[ABCFGHLJPT][A-Z][0-9]{4}[A-Z]\b/g, R)                                                  // PAN (4th char = holder type)
    .replace(/\b[3-6]\d{3}(?:[ -]?\d{4}){2}[ -]?\d{3,4}\b/g, m => (luhn(m.replace(/\D/g, '')) ? R : m));      // card numbers (Luhn-valid)
}

/** Replaces literal secret values (the OTP, password, cookie values...) and secret-looking values anywhere in a string. */
export function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join(R);
  return scrubPatterns(out);
}

function deepScrub<T>(v: T, secrets: string[]): T {
  if (typeof v === 'string') return scrub(v, secrets) as T;
  if (Array.isArray(v)) return v.map(x => deepScrub(x, secrets)) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepScrub(x, secrets)])) as T;
  return v;
}

/** Collects literal secrets seen in the run: cookie values, auth headers, set-cookie values. */
export function harvestSecrets(r: RunResult, extra: Array<string | undefined> = []): string[] {
  const out = new Set<string>(extra.filter((x): x is string => !!x));
  const fromCookie = (c: string) => c.split(/;\s*/).forEach(p => { const v = p.split('=').slice(1).join('='); if (v && v.length >= 8) out.add(v); });
  for (const q of r.requests) {
    for (const [k, v] of Object.entries(q.headers ?? {})) {
      if (/^cookie$/i.test(k)) fromCookie(v);
      else if (isSecretHeader(k) && v.length >= 8) { out.add(v); const tok = v.split(/\s+/).pop(); if (tok && tok.length >= 8) out.add(tok); }
    }
    for (const [k, v] of Object.entries(q.responseHeaders ?? {})) {
      if (/^set-cookie$/i.test(k)) v.split('\n').forEach(c => fromCookie(c.split(';')[0]));
      else if (isSecretHeader(k) && v.length >= 8) out.add(v); // e.g. x-new-session: sess_... is scrubbed everywhere else too
    }
  }
  return [...out].sort((a, b) => b.length - a.length); // longest first so substrings don't break replacement
}

/** Object keys that are really data: emails, numbers, UUIDs, JWTs, prefixed IDs, token-like strings. */
const dynamicKey = (k: string) =>
  /@/.test(k) || /^eyJ/.test(k) || /^\d+$/.test(k) || UUIDRE.test(k) || /^[A-Za-z]{2,8}_[A-Za-z0-9]{8,}$/.test(k) || looksLikeToken(k, 12) || (k.length >= 12 && /\d/.test(k) && /[A-Za-z]/.test(k) && !/[_-][a-z]/.test(k) && !/^[a-z]+[A-Z]/.test(k));

/** Structure without values: {"user":{"email":"string","age":"number"}}. Enough to write tests, nothing to leak. */
export function shapeOf(text?: string): unknown {
  if (text == null || text === '') return undefined;
  const walk = (v: unknown, d: number): unknown => {
    if (d > 6) return '…';
    if (Array.isArray(v)) return v.length ? [walk(v[0], d + 1)] : [];
    if (v && typeof v === 'object') {
      // Keys that are data (emails, IDs, tokens, JWTs) collapse to one "<key>" entry: map-shaped objects keep their structure, not their keys.
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v).slice(0, 200)) {
        const key = dynamicKey(k) ? '<key>' : k;
        if (!(key in out) && Object.keys(out).length < 50) out[key] = walk(x, d + 1);
      }
      return out;
    }
    return v === null ? 'null' : typeof v;
  };
  try { return { kind: 'json', shape: walk(JSON.parse(text), 0) }; } catch {}
  const t = text.trimStart();
  return { kind: t.startsWith('{') || t.startsWith('[') ? 'json-truncated' : t.startsWith('<') ? 'html' : 'text', bytes: Buffer.byteLength(text) };
}

/** Evidence snippet for a finding: redact the WHOLE text first (so JSON still parses), then cut. */
export function evidenceSnippet(text: string, secrets: string[] = [], max = 300): string {
  return scrub(redactBody(text) ?? '', secrets).slice(0, max);
}

function redactRequest(q: CapturedRequest, secrets: string[]): CapturedRequest {
  // Raw bodies are NEVER persisted: only their structure.
  const { postData, responseSample, ...rest } = q;
  return {
    ...rest,
    url: scrub(redactUrl(q.url), secrets),
    pageUrl: scrub(redactUrl(q.pageUrl), secrets),
    headers: redactHeaders(q.headers),
    responseHeaders: redactHeaders(q.responseHeaders),
    bodyShape: shapeOf(postData),
    responseShape: shapeOf(responseSample),
  };
}

const REGISTERED = new WeakMap<RunResult, Set<string>>();
/** Registers secrets the moment they're known (OTP entered, password loaded), so mid-run API reads are redacted too. */
export function registerSecret(r: RunResult, ...vals: Array<string | undefined>) {
  const set = REGISTERED.get(r) ?? new Set<string>();
  for (const v of vals) if (v) set.add(v);
  REGISTERED.set(r, set);
}

/** Safe copy of a run for disk/API. */
export function redactRun(r: RunResult, extraSecrets: Array<string | undefined> = []): RunResult {
  const secrets = harvestSecrets(r, [...extraSecrets, ...(REGISTERED.get(r) ?? [])]);
  const steps = r.steps.map(s => ({
    ...s,
    url: scrub(redactUrl(s.url), secrets),
    value: s.selector === 'otp' || s.selector === 'password' || (s.value && /^\d{4,8}$/.test(s.value) && s.selector === 'otp') ? R : s.value && scrub(s.value, secrets),
  }));
  return deepScrub({
    ...r,
    steps,
    requests: r.requests.map(q => redactRequest(q, secrets)),
    findings: r.findings.map(f => ({ ...f, url: redactUrl(f.url), evidence: typeof f.evidence === 'string' ? redactBody(f.evidence) : f.evidence && JSON.parse(redactBody(JSON.stringify(f.evidence))!) })),
  }, secrets);
}
