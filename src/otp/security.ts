import type { Cookie } from 'playwright-core';
import type { CapturedRequest, Finding } from '../engine/types.js';
import type { OtpContext } from '../engine/auth.js';
import { guardedFetch, isAppUrl, type GuardOptions } from '../net/guard.js';
import { evidenceSnippet } from '../engine/redact.js';
import { urlLooksDangerous } from '../engine/safety.js';

let GUARD: GuardOptions = {};

/**
 * OTP security checks, run after a successful OTP login:
 *  1. leak        – code appears in a response body/header/URL
 *  2. bypass      – protected APIs work with the pre-verification session
 *  3. reuse       – the same code verifies twice
 *  4. wrong code  – an incorrect code is accepted
 *  5. brute force – no lockout/429 after many wrong attempts
 *  6. weak code   – fewer than 6 digits
 * Staging only: these send real verify requests and may lock the test account.
 */
export async function checkOtpSecurity(ctx: OtpContext, requests: CapturedRequest[], opts: { bruteAttempts?: number; guard?: GuardOptions; extraOrigins?: string[]; aggressive?: boolean } = {}): Promise<Finding[]> {
  GUARD = opts.guard ?? {};
  const out: Finding[] = [];
  const add = (severity: Finding['severity'], url: string, message: string, repro: string[], evidence?: unknown) =>
    out.push({ type: 'otp-security', severity, url, message, repro, evidence });

  // Only ever replay the app's OWN requests (with its cookies/tokens). Third-party calls (analytics, CDNs) are never touched.
  const appOrigin = ctx.appOrigin;
  requests = appOrigin ? requests.filter(r => isAppUrl(r.url, appOrigin, opts.extraOrigins ?? [])) : requests;
  const verify = [...requests].reverse().find(r => r.method !== 'GET' && (r.postData?.includes(ctx.code) || r.url.includes(ctx.code)));
  if (!verify) return [{ type: 'otp-security', severity: 'info', url: '', message: 'Could not identify the OTP verify request; OTP checks skipped' }];
  const verifyIdx = requests.indexOf(verify);

  // 1. Leak
  for (const r of requests.slice(0, verifyIdx)) {
    const where = r.responseSample?.includes(ctx.code) ? 'response body'
      : Object.values(r.responseHeaders ?? {}).some(v => v.includes(ctx.code)) ? 'response header'
      : r.url.includes(ctx.code) ? 'URL' : null;
    if (where) add('critical', r.url, `OTP leaked in ${where} of ${r.method} ${new URL(r.url).pathname}: anyone can log in as any user without access to their inbox/phone`,
      [`Request an OTP for any account`, `Read the ${where} of ${r.method} ${r.url}`, `The code appears in it in plain text`], evidenceSnippet(r.responseSample ?? '', [ctx.code]));
  }

  // 2. Bypass: replay authenticated GET APIs after verify with ONLY pre-verify credentials.
  // Cookie apps: the pre-verify cookie jar. Token apps: the Authorization header seen before verify (if any), never the post-verify one.
  const preCookie = cookieHeader(ctx.preVerifyCookies);
  const preAuth = [...requests.slice(0, verifyIdx)].reverse().find(r => r.headers.authorization)?.headers.authorization ?? '';
  const STRIP = { cookie: '', authorization: '', 'x-auth-token': '', 'x-access-token': '', 'x-session-id': '' };
  const protectedApis = dedupe(requests.slice(verifyIdx + 1).filter(r => r.method === 'GET' && !urlLooksDangerous(r.url, r.headers) && r.status && r.status < 300 && /json/.test(r.responseHeaders?.['content-type'] ?? '')));
  for (const r of protectedApis.slice(0, 5)) {
    const anon = await send(r, STRIP); // no credentials at all
    if (anon && anon.status < 300) continue; // endpoint is public anyway; not a bypass
    const pre = await send(r, { ...STRIP, cookie: preCookie, authorization: preAuth });
    if (pre && pre.status < 300) add('critical', r.url, `OTP bypass: ${new URL(r.url).pathname} returns data with the session issued BEFORE the OTP was verified`,
      ['Enter email and request OTP', 'Do not enter the OTP', `Call GET ${r.url} with only the ${preAuth ? 'token' : 'cookie'} issued before the OTP step`, `Got ${pre.status} with user data`]);
  }

  // Everything below sends verify attempts (wrong code, reuse, brute force): they count toward the account's lockout
  // and can consume the OTP, so they only run with --aggressive. Safe mode keeps the passive checks above (leak, bypass via GET).
  if (!opts.aggressive) {
    out.push({ type: 'otp-security', severity: 'info', url: verify.url, message: 'Wrong-code, reuse and brute-force checks skipped (they send verify attempts that count toward lockout). Re-run with --aggressive on a staging test account.' });
    if (ctx.code.length < 6) add('minor', verify.url, `OTP is only ${ctx.code.length} digits; 6+ recommended`, []);
    return out;
  }

  // Baseline wrong response
  const wrongCode = ctx.code.split('').map(d => String((Number(d) + 1) % 10)).join('');
  const wrong = await send(verify, {}, swapCode(verify, ctx.code, wrongCode));
  const wrongBody = wrong ? await wrong.clone().text() : ''; // clone: `wrong` is inspected again below
  const looksOk = async (res: Response | null) => (res ? verifySucceeded(res.status, await res.clone().text(), wrongBody) : false);

  // 4. Wrong code accepted
  if (await looksOk(wrong)) add('critical', verify.url, `Incorrect OTP ${wrongCode} was accepted`, [`Request OTP`, `Submit ${wrongCode} instead of the real code`, `Login succeeds`]);

  // 3. Reuse
  const reuse = await send(verify, {}, verify.postData);
  if (await looksOk(reuse)) add('major', verify.url, 'OTP can be reused: the same code verified a second time after a successful login',
    ['Log in with a valid OTP', `Replay POST ${new URL(verify.url).pathname} with the same code`, `Server returns ${reuse!.status} success again`]);

  // 5. Brute force / rate limiting — against a FRESH, unused OTP. Can lock the account / spam OTPs: --aggressive only.
  const sendReq = [...requests.slice(0, verifyIdx)].reverse().find(r => r.method !== 'GET' && r.postData?.includes(ctx.identifier));
  if (sendReq) await send(sendReq, { cookie: preCookie });
  const n = opts.bruteAttempts ?? 15;
  const statuses: number[] = [];
  let inconclusive = false;
  for (let i = 0; i < n; i++) {
    const guess = String((Number(wrongCode) + 7919 * (i + 1)) % 10 ** ctx.code.length).padStart(ctx.code.length, '0');
    if (guess === ctx.code) continue;
    const r = await send(verify, {}, swapCode(verify, ctx.code, guess));
    statuses.push(r?.status ?? 0);
    const text = r ? await r.text() : '';
    if (r && (r.status === 429 || /too many|locked|try again later|limit/i.test(text))) break;
    if (/no otp|not requested|request a new|otp expired|code expired/i.test(text)) { inconclusive = true; break; }
  }
  if (inconclusive) out.push({ type: 'otp-security', severity: 'info', url: verify.url, message: 'Brute-force check inconclusive: server reports no active OTP (could not request a fresh one)' });
  const limited = statuses.some(s => s === 429 || s === 0) || statuses.length < n - 1;
  if (!limited && !inconclusive) add('major', verify.url, `No brute-force protection: ${statuses.length} wrong OTPs in a row were all processed (statuses: ${[...new Set(statuses)].join(',')}). A ${ctx.code.length}-digit code can be guessed.`,
    [`Request OTP`, `Send ${statuses.length}+ wrong codes to ${new URL(verify.url).pathname}`, `Never rate-limited or locked out`]);

  // 6. Weak code
  if (ctx.code.length < 6) add('minor', verify.url, `OTP is only ${ctx.code.length} digits; 6+ recommended`, []);
  return out;
}

function swapCode(r: CapturedRequest, code: string, next: string) { return r.postData?.split(code).join(next); }

function cookieHeader(cs: Cookie[]) { return cs.map(c => `${c.name}=${c.value}`).join('; '); }

function dedupe(rs: CapturedRequest[]) {
  const m = new Map<string, CapturedRequest>();
  for (const r of rs) m.set(r.url.split('?')[0], r);
  return [...m.values()];
}

async function send(r: CapturedRequest, override: Record<string, string>, body?: string) {
  const h: Record<string, string> = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !k.startsWith(':') && !['content-length', 'host', 'connection'].includes(k)));
  for (const [k, v] of Object.entries(override)) { if (v) h[k] = v; else delete h[k]; }
  try { return await guardedFetch(r.url, { method: r.method, headers: h, body: r.method === 'GET' ? undefined : (body ?? r.postData), signal: AbortSignal.timeout(10000) }, GUARD, 0); }
  catch { return null; }
}

/**
 * Did a verify call succeed? Reads the response's meaning instead of grepping for words
 * ({"ok":true,"error":null} is a success; {"success":false} with HTTP 200 is a failure).
 */
export function verifySucceeded(status: number, body: string, wrongBody: string): boolean {
  if (status >= 300) return false;
  let j: any;
  try { j = JSON.parse(body); } catch { j = undefined; }
  if (j && typeof j === 'object' && !Array.isArray(j)) {
    const flags = ['ok', 'success', 'verified', 'valid', 'authenticated', 'status'].map(k => j[k]);
    if (flags.some(v => v === false || v === 'error' || v === 'failed' || v === 'fail')) return false;
    if (flags.some(v => v === true || v === 'ok' || v === 'success' || v === 'verified')) return true;
    const err = j.error ?? j.errors ?? j.error_message ?? j.errorMessage;
    if (err != null && err !== false && err !== '' && !(Array.isArray(err) && !err.length)) return false;
    if (['token', 'accessToken', 'access_token', 'jwt', 'session', 'user'].some(k => j[k])) return true;
    return body !== wrongBody;
  }
  return body !== wrongBody && !/invalid|incorrect|wrong|expired|failed|not match/i.test(body);
}
