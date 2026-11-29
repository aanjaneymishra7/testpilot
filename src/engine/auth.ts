import type { Page, Cookie, Locator } from 'playwright-core';
import { isDangerous } from './safety.js';
import { isAppUrl } from '../net/guard.js';

export class LoginSiteError extends Error {}

/** Credentials and OTPs are only ever typed on the login site itself (or origins the user listed). */
function assertOnLoginSite(page: Page, cfg: AuthConfig, what: string) {
  const here = page.url();
  if (!isAppUrl(here, cfg.loginUrl, cfg.extraOrigins ?? [])) {
    throw new LoginSiteError(`Login page moved to ${new URL(here).origin} (expected ${new URL(cfg.loginUrl).origin}); refusing to enter the ${what}. If this is your SSO/identity provider, add it to apiOrigins.`);
  }
}
import type { OtpSource } from '../otp/inbox.js';
import { totp } from '../otp/totp.js';
import type { RunResult } from './types.js';
import { registerSecret } from './redact.js';

export interface AuthConfig {
  loginUrl: string;
  /** Email/phone/username. If omitted with otp=email, a fresh test-inbox address is generated. */
  identifier?: string;
  password?: string;
  otp?: 'email' | 'sms' | 'totp' | 'none';
  totpSecret?: string;
  /** Fallback for knowing login worked; default = OTP field disappears and URL changes. */
  successUrlPattern?: string;
  /** Only accept OTP emails/SMS whose sender matches (e.g. "no-reply@myapp.com" or a regex). Guards against spoofed codes. */
  otpFrom?: string;
  /** Other origins the login legitimately goes through (e.g. your SSO provider). Set from apiOrigins. */
  extraOrigins?: string[];
}

export interface OtpContext {
  code: string;
  identifier: string;
  preVerifyCookies: Cookie[];
  enteredAt: number;
  /** Origin of the login page; security replays are limited to it. */
  appOrigin?: string;
}

const OTP_SINGLE = [
  'input[autocomplete="one-time-code"]',
  'input[name*="otp" i]', 'input[id*="otp" i]', 'input[placeholder*="otp" i]',
  'input[name*="code" i]:not([type=hidden])', 'input[id*="code" i]:not([type=hidden])', 'input[placeholder*="code" i]',
  'input[name*="pin" i]', 'input[aria-label*="code" i]',
].join(', ');

async function visible(page: Page, sel: string) {
  const all = await page.locator(sel).all();
  const out = [];
  for (const l of all) if (await l.isVisible().catch(() => false)) out.push(l);
  return out;
}

/** Finds OTP inputs: either one field, or N single-char boxes (split OTP UI). */
export async function findOtpInputs(page: Page) {
  const boxes = await visible(page, 'input[maxlength="1"]');
  if (boxes.length >= 4 && boxes.length <= 8) return { kind: 'split' as const, inputs: boxes };
  const single = await visible(page, OTP_SINGLE);
  if (single.length) return { kind: 'single' as const, inputs: [single[0]] };
  return null;
}

/** Login-step buttons that contain a "dangerous" word but are exactly what a login needs ("Send OTP", "Get code"). */
const LOGIN_OK = /^\s*(((send|get|resend|request|email|text|sms)( me)?( the| a| my)?\s+(otp|code|one[- ]time|verification|login|sign[- ]?in|magic)\b.*)|verify|confirm|continue|next|submit|ok|log ?in|sign ?in)\s*$/i;

/**
 * Submits the login step SAFELY: only buttons inside the same form as `anchor` (the field we just filled), never a
 * dangerous one (unless it's a login phrase like "Send OTP"), preferring labels matching `hint`. If nothing safe
 * matches, press Enter in the field instead of clicking some random first button.
 */
async function clickSubmit(page: Page, hint: RegExp, anchor?: Locator) {
  const form = anchor ? anchor.locator('xpath=ancestor::form[1]') : null;
  const scope = form && (await form.count()) === 1 ? form : page.locator('body');
  const btns = scope.locator('button, input[type=submit], input[type=button], [role=button]');
  const infos: Array<{ label: string; allText: string; type: string; className: string; id: string; formAction: string; visible: boolean }> = await btns.evaluateAll(els => els.map((b: any) => ({
    label: String(b.innerText || b.value || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim().slice(0, 80),
    allText: [b.innerText, b.value, b.getAttribute('aria-label'), b.getAttribute('title')].filter(Boolean).join(' | ').slice(0, 300),
    type: String(b.type || '').toLowerCase(), className: String(b.getAttribute('class') || ''), id: b.id || '', formAction: b.form?.getAttribute('action') || '',
    visible: !!(b.offsetWidth || b.offsetHeight || b.getClientRects().length),
  })));
  const inForm = !!form && (await form.count()) === 1;
  // Generic words (Confirm/OK/Submit/Continue) are only trusted INSIDE the login form; on the whole page they could be anything.
  const GENERIC = /^\s*(confirm|ok|okay|submit|continue|next|yes)\s*$/i;
  const safe = infos.map((x, i) => ({ ...x, i })).filter(x => x.visible && (inForm || !GENERIC.test(x.label)) && (LOGIN_OK.test(x.label) || !isDangerous({ ...x, tag: 'button' })));
  const pick = safe.find(x => hint.test(x.allText)) ?? (form && (await form.count()) === 1 ? safe.find(x => x.type === 'submit') : undefined);
  if (pick) { await btns.nth(pick.i).click(); return; }
  if (anchor) await anchor.press('Enter'); else await page.keyboard.press('Enter');
}

/** successUrl comes from config/knowledge files: an invalid regex must fail the check, not crash the run. */
function safeTest(pattern: string, url: string) { try { return new RegExp(pattern).test(url); } catch { return false; } }

async function settle(page: Page) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
}

/**
 * Drives a login flow: identifier -> (password) -> OTP from email/SMS/TOTP -> verify.
 * Returns the OTP context for the security checks.
 */
export async function login(page: Page, cfg: AuthConfig, sources: { email?: OtpSource; sms?: OtpSource }, result: RunResult): Promise<OtpContext | null> {
  const mode = cfg.otp ?? 'none';
  const source = mode === 'email' ? sources.email : mode === 'sms' ? sources.sms : undefined;
  if ((mode === 'email' || mode === 'sms') && !source) throw new Error(`otp=${mode} but no ${mode} source configured`);
  const identifier = cfg.identifier ?? source?.newAddress() ?? '';
  const log = (action: 'goto' | 'fill' | 'click' | 'submit', selector?: string, value?: string) =>
    result.steps.push({ action, selector, value, url: page.url() });

  await page.goto(cfg.loginUrl, { waitUntil: 'networkidle' });
  log('goto');

  const idField = (await visible(page, 'input[type=email], input[type=tel], input[name*="email" i], input[name*="phone" i], input[name*="mobile" i], input[name*="user" i], input[autocomplete=username]'))[0];
  if (!idField) throw new Error(`No email/phone field on ${cfg.loginUrl}`);
  assertOnLoginSite(page, cfg, 'login identifier');
  await idField.fill(identifier); log('fill', 'identifier', identifier);

  const pw = (await visible(page, 'input[type=password]'))[0];
  if (pw && cfg.password) { assertOnLoginSite(page, cfg, 'password'); await pw.fill(cfg.password); log('fill', 'password', '••••'); }

  const since = Date.now();
  await clickSubmit(page, /send|otp|continue|next|log ?in|sign ?in|get code/i, pw && cfg.password ? pw : idField); log('submit');
  await settle(page);

  // Two-step login (identifier first, password on the NEXT screen). Only when the first screen had NO password field:
  // if we already typed the password and the field is still there, it was rejected, and typing it again would only
  // burn another attempt towards the site's account lockout.
  if (!pw && cfg.password && !(await findOtpInputs(page)) && (await visible(page, 'input[type=password]')).length) {
    assertOnLoginSite(page, cfg, 'password');
    const pw2 = (await visible(page, 'input[type=password]'))[0];
    await pw2.fill(cfg.password); log('fill', 'password', '••••');
    await clickSubmit(page, /continue|next|log ?in|sign ?in/i, pw2); log('submit'); await settle(page);
  }

  if (mode === 'none') {
    // Prove the login worked: the password form must be gone, and the success URL (if given) must match.
    const stillPw = (await visible(page, 'input[type=password]')).length > 0;
    const okByUrl = cfg.successUrlPattern ? safeTest(cfg.successUrlPattern, page.url()) : true;
    const loggedIn = !stillPw && okByUrl;
    if (!loggedIn) {
      result.findings.push({ type: 'auth', severity: 'critical', url: page.url(), message: stillPw
        ? 'Login failed: the login form was still shown after submitting the credentials (wrong password, CAPTCHA, or a changed form). Pages behind the login were NOT tested.'
        : `Login did not reach the expected page (successUrl ${cfg.successUrlPattern}). Pages behind the login were NOT tested.` });
    }
    result.auth = { loggedIn, identifier, method: mode, landedOn: page.url() };
    return null;
  }

  const otp = await (async () => {
    for (let i = 0; i < 20; i++) { const f = await findOtpInputs(page); if (f) return f; await page.waitForTimeout(500); }
    return null;
  })();
  if (!otp) {
    result.findings.push({ type: 'auth', severity: 'critical', url: page.url(), message: 'Login failed: the OTP screen never appeared after submitting the login form. Pages behind the login were NOT tested.' });
    result.auth = { loggedIn: false, identifier, method: mode, landedOn: page.url() };
    return null;
  }

  const code = mode === 'totp'
    ? totp(cfg.totpSecret ?? (() => { throw new Error('otp=totp needs totpSecret'); })())
    : await source!.waitForOtp(identifier, { since: since - 2000, timeoutMs: 60000, length: otp.kind === 'split' ? otp.inputs.length : undefined, from: cfg.otpFrom ? new RegExp(cfg.otpFrom.replace(/[.+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined });

  registerSecret(result, code); // redacted from API output immediately, not only at the end of the run
  assertOnLoginSite(page, cfg, 'one-time code');
  const preVerifyCookies = await page.context().cookies();
  const enteredAt = Date.now();
  if (otp.kind === 'split') {
    for (let i = 0; i < otp.inputs.length; i++) await otp.inputs[i].fill(code[i] ?? '');
  } else {
    await otp.inputs[0].fill(code);
  }
  log('fill', 'otp', code);
  const urlBefore = page.url();
  await clickSubmit(page, /verify|confirm|submit|continue|log ?in|sign ?in/i, otp.inputs[otp.inputs.length - 1]); log('submit');
  // Success = URL changes or the OTP field disappears (SPAs redirect after an async verify call)
  let stillOtp = await findOtpInputs(page);
  for (let i = 0; i < 20 && stillOtp && page.url() === urlBefore; i++) { await page.waitForTimeout(500); stillOtp = await findOtpInputs(page); }
  await settle(page);
  stillOtp = await findOtpInputs(page);
  const okByUrl = cfg.successUrlPattern ? safeTest(cfg.successUrlPattern, page.url()) : true;
  if (stillOtp || !okByUrl) {
    result.findings.push({ type: 'page-crash', severity: 'critical', url: page.url(), message: `Login with a valid OTP (${code}) did not succeed` });
  }
  result.auth = { loggedIn: !stillOtp && okByUrl, identifier, method: mode, landedOn: page.url() };
  return { code, identifier, preVerifyCookies, enteredAt, appOrigin: new URL(cfg.loginUrl).origin };
}
