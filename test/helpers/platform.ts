/** A platform instance on a throwaway database, with helpers to create confirmed users and call the API as them. */
import assert from 'node:assert/strict';
import { freshDb } from './pg.js';
import { buildPlatform } from '../../src/platform/app.js';
import { MemoryMailer } from '../../src/accounts/mailer.js';
import { SecretBox } from '../../src/platform/secrets.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { totp } from '../../src/otp/totp.js';

export const APP = 'https://app.test';
export const PW = 'correct-Horse-battery-9';

export interface As { cookie: string; csrf: string; email: string; id: string; /** SCOPE-14: an admin console session */ admin?: boolean; }
export const ADMIN_PW = 'admin-Staple-battery-77';

export async function platform(extra: Partial<import('../../src/platform/app.js').PlatformOptions> = {}) {
  const db = await freshDb();
  const mail = new MemoryMailer();
  const clock = { t: Date.parse('2026-11-17T10:00:00Z') };
  const secretBox = new SecretBox(randomBytes(32).toString('hex'));
  const outRoot = extra.outRoot ?? mkdtempSync(join(tmpdir(), 'tp-out-'));
  const { app, accounts, ...rest } = await buildPlatform({ db, mailer: mail, appUrl: APP, now: () => new Date(clock.t), secretBox, outRoot, ...extra });
  const flush = async () => { await accounts.flush(); await (rest as any).flush?.(); };
  const post = (url: string, payload: any, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json', ...headers } });
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
  /** Calls the API as a logged-in user (cookie + CSRF token). */
  const as = (u: As) => {
    const h = (extra: Record<string, string> = {}) => ({ cookie: u.cookie, [u.admin ? 'x-admin-csrf' : 'x-csrf-token']: u.csrf, ...extra });
    return {
      get: (url: string) => app.inject({ method: 'GET', url, headers: h() }),
      post: (url: string, payload?: any) => app.inject({ method: 'POST', url, payload, headers: h(payload === undefined ? {} : { 'content-type': 'application/json' }) }),
      patch: (url: string, payload?: any) => app.inject({ method: 'PATCH', url, payload, headers: h({ 'content-type': 'application/json' }) }),
      put: (url: string, payload?: any) => app.inject({ method: 'PUT', url, payload, headers: h({ 'content-type': 'application/json' }) }),
      del: (url: string, payload?: any) => app.inject({ method: 'DELETE', url, payload, headers: h(payload === undefined ? {} : { 'content-type': 'application/json' }) }),
    };
  };
  async function user(email: string, password = PW): Promise<As> {
    assert.equal((await post('/auth/signup', { email, password })).statusCode, 202);
    await flush();
    assert.equal((await post('/auth/verify-email', { token: mail.link(email, '/verify-email') })).statusCode, 200);
    const r = await post('/auth/login', { email, password });
    assert.equal(r.statusCode, 200, r.body);
    return { cookie: String(r.headers['set-cookie']).split(';')[0], csrf: r.json().csrfToken, email, id: r.json().user.id };
  }
  async function relogin(u: As, password = PW): Promise<As> {
    const r = await post('/auth/login', { email: u.email, password });
    assert.equal(r.statusCode, 200, r.body);
    return { ...u, cookie: String(r.headers['set-cookie']).split(';')[0], csrf: r.json().csrfToken };
  }
  /** The current authenticator code for a secret, one 30 s step later each call (a code is accepted once). */
  const code = (secret: string) => { clock.t += 30_000; return totp(secret, { time: clock.t }); };
  /** SCOPE-14: a separate admin account, logged in, with its one-time password already changed. */
  async function admin(email: string): Promise<As & { secret: string; password: string }> {
    const c = await (rest as any).adminAuth.create(email, 'test');
    let r = await post('/admin/api/login', { email, password: c.password, code: code(c.totpSecret) });
    assert.equal(r.statusCode, 200, r.body);
    let a: any = { cookie: String(r.headers['set-cookie']).split(';')[0], csrf: r.json().csrfToken, email, id: c.id, admin: true };
    const ch = await as(a).post('/admin/api/me/password', { current: c.password, next: ADMIN_PW });
    assert.equal(ch.statusCode, 200, ch.body);
    return { ...a, secret: c.totpSecret, password: ADMIN_PW };
  }
  async function adminLogin(email: string, secret: string, password = ADMIN_PW) {
    return post('/admin/api/login', { email, password, code: code(secret) });
  }
  return { db, mail, clock, app, accounts, flush, post, get, as, user, relogin, admin, adminLogin, code, secretBox, outRoot, ...rest };
}

/** Logs in at /admin/login like a person: email, password, a fresh authenticator code. */
export async function adminLoginInBrowser(page: any, t: any, base: string, email: string, password: string, secret: string) {
  await page.goto(base + '/admin/login');
  await page.getByLabel('Email').fill(email); await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Authenticator code').fill(t.code(secret));
  await page.getByRole('button', { name: 'Log in' }).click();
}
