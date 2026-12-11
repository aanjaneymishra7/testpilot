/**
 * /auth/* HTTP routes.
 *  - Session cookie: HttpOnly, SameSite=Lax, Secure + "__Host-" prefix in production (can't be set by a subdomain, can't be read by scripts).
 *  - CSRF: every /auth POST must be JSON (a cross-site HTML form can't send that without a CORS preflight we never allow),
 *    a present Origin header must be our own, and session-changing calls also need the x-csrf-token header.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { UserSettings } from './settings.js';
import type { Accounts, SessionInfo } from './service.js';

export interface AuthRouteOptions { appUrl: string; secureCookies: boolean; sessionDays?: number; }

declare module 'fastify' {
  interface FastifyRequest { session?: SessionInfo | null; sessionToken?: string; }
}

export const cookieName = (secure: boolean) => secure ? '__Host-tp_session' : 'tp_session';
/** Remembered browser (see Accounts.login): lets a known browser log in even when its IP or email is being hammered. */
export const deviceCookieName = (secure: boolean) => secure ? '__Host-tp_device' : 'tp_device';

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header || header.length > 8192) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

const Email = z.string().max(320);
/** Answers that must not reveal whether an account exists take the same time either way (work + padding to a floor). */
async function fixedTime<T>(minMs: number, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await fn(); }
  finally { const left = minMs - (performance.now() - start); if (left > 0) await new Promise(r => setTimeout(r, left + Math.random() * 5)); }
}
const Password = z.string().max(1000);
const Token = z.string().max(200);

export async function authRoutes(app: FastifyInstance, accounts: Accounts, o: AuthRouteOptions) {
  const name = cookieName(o.secureCookies);
  const origin = new URL(o.appUrl).origin;
  const setCookie = (reply: FastifyReply, value: string, maxAgeS: number) => reply.header('set-cookie',
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${o.secureCookies ? '; Secure' : ''}`);

  // Resolve the session (if any) for every request; later steps use req.session.
  app.addHook('onRequest', async req => {
    // /v1/* is the API-key API: cookies are ignored there entirely (no session, so no CSRF surface).
    if (req.url.startsWith('/v1/')) { req.session = null; return; }
    const token = readCookie(req.headers.cookie, name);
    req.sessionToken = token;
    req.session = token ? await accounts.session(token) : null;
  });

  // CSRF / cross-site protections for every state-changing request.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const o2 = req.headers.origin;
    if (o2 !== undefined && o2 !== origin) return reply.code(403).send({ error: 'bad_origin' });
    const ct = String(req.headers['content-type'] ?? '');
    if (req.body !== undefined && !/^application\/json\b/i.test(ct)) return reply.code(415).send({ error: 'json_required' });
    if (req.session && req.routeOptions.config && (req.routeOptions.config as any).csrf !== false) {
      if (req.headers['x-csrf-token'] !== req.session.csrfToken) return reply.code(403).send({ error: 'bad_csrf_token' });
    }
  });

  const body = <T extends z.ZodTypeAny>(schema: T, req: FastifyRequest, reply: FastifyReply): z.infer<T> | undefined => {
    const r = schema.safeParse(req.body ?? {});
    if (!r.success) { reply.code(400).send({ error: 'bad_request' }); return undefined; }
    return r.data;
  };
  const userSettings = new UserSettings(accounts.database);
  const me = async (s: SessionInfo) => ({ settings: await userSettings.get(s.userId), user: { id: s.userId, email: s.email, name: await accounts.nameOf(s.userId) }, csrfToken: s.csrfToken });

  // Login/signup/reset don't need a CSRF token even if an old cookie is present (they create or replace sessions).
  const noCsrf = { config: { csrf: false } };

  app.post('/auth/signup', noCsrf, async (req, reply) => {
    // inviteCode: still accepted from old links and scripts, and ignored (SCOPE-19: open sign-up)
    const b = body(z.object({ email: Email, password: Password, inviteCode: z.string().max(100).optional(),
      name: z.string().max(300).optional(), orgName: z.string().max(300).optional(), passwordConfirm: Password.optional() }), req, reply); if (!b) return;
    const r = await accounts.signup(b.email, b.password, req.ip, { name: b.name, orgName: b.orgName, passwordConfirm: b.passwordConfirm });
    if (!r.ok) return reply.code(r.error === 'rate_limited' ? 429 : 400).send({ error: r.error, message: r.message });
    return reply.code(202).send({ message: 'Check your email to finish creating your account.' });
  });


  app.post('/auth/verify-email', noCsrf, async (req, reply) => {
    const b = body(z.object({ token: Token }), req, reply); if (!b) return;
    if (!(await accounts.verifyEmail(b.token))) return reply.code(400).send({ error: 'invalid_token', message: 'This link is invalid or has expired.' });
    return { message: 'Email confirmed. You can log in now.' };
  });

  app.post('/auth/resend-verification', noCsrf, async (req, reply) => {
    const b = body(z.object({ email: Email }), req, reply); if (!b) return;
    await fixedTime(250, () => accounts.resendVerification(b.email));
    return reply.code(202).send({ message: 'If that account exists and isn\'t confirmed yet, we sent a new link.' });
  });

  app.post('/auth/login', noCsrf, async (req, reply) => {
    const b = body(z.object({ email: Email, password: Password }), req, reply); if (!b) return;
    const r = await accounts.login(b.email, b.password, req.ip, readCookie(req.headers.cookie, deviceCookieName(o.secureCookies)));
    if (!r.ok) {
      if (r.error === 'busy') return reply.code(503).header('retry-after', '5').send({ error: 'busy', message: 'Too many sign-in requests right now. Try again in a moment.' });
      if (r.error === 'rate_limited') return reply.code(429).header('retry-after', '900').send({ error: r.error, message: 'Too many failed attempts. Wait 15 minutes or reset your password.' });
      if (r.error === 'suspended') return reply.code(403).send({ error: r.error, message: 'This account is suspended. Contact TestPilot support if you think this is a mistake.' });
      if (r.error === 'email_not_verified') return reply.code(403).send({ error: r.error, message: 'Confirm your email first: we sent you a new link.' });
      return reply.code(401).send({ error: r.error, message: 'Wrong email or password.' });
    }
    if (req.sessionToken) await accounts.logout(req.sessionToken); // no session fixation: always a brand-new session
    const cookies = [`${name}=${r.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${(o.sessionDays ?? 30) * 86_400}${o.secureCookies ? '; Secure' : ''}`];
    if (r.newDeviceToken) cookies.push(`${deviceCookieName(o.secureCookies)}=${r.newDeviceToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${365 * 86_400}${o.secureCookies ? '; Secure' : ''}`);
    reply.header('set-cookie', cookies);
    return me(r.session);
  });

  app.post('/auth/logout', async (req, reply) => {
    if (req.sessionToken) await accounts.logout(req.sessionToken);
    setCookie(reply, '', 0);
    return reply.code(204).send();
  });

  app.post('/auth/logout-all', async (req, reply) => {
    if (!req.session) return reply.code(401).send({ error: 'not_logged_in' });
    await accounts.logoutEverywhere(req.session.userId);
    setCookie(reply, '', 0);
    return reply.code(204).send();
  });

  app.get('/auth/me', async (req, reply) => req.session ? me(req.session) : reply.code(401).send({ error: 'not_logged_in' }));

  app.post('/auth/forgot-password', noCsrf, async (req, reply) => {
    const b = body(z.object({ email: Email }), req, reply); if (!b) return;
    await fixedTime(250, () => accounts.forgotPassword(b.email));
    return reply.code(202).send({ message: 'If an account uses that email, we sent a reset link.' });
  });

  app.post('/auth/reset-password', noCsrf, async (req, reply) => {
    const b = body(z.object({ token: Token, password: Password }), req, reply); if (!b) return;
    const r = await accounts.resetPassword(b.token, b.password);
    if (!r.ok) return reply.code(400).send({ error: r.error, message: r.message });
    setCookie(reply, '', 0);
    return { message: 'Password changed. Log in with your new password.' };
  });
}
