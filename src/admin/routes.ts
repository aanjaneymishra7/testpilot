/**
 * SCOPE-12/14: the super-admin console (/admin/*) and its API (/admin/api/*).
 * An admin is a separate account (auth.ts) with its own cookie, session and CSRF token. A customer session or API key
 * never gets in: the data API answers 404 to anyone without an admin session, as if it didn't exist.
 * Every POST needs the admin CSRF token (x-admin-csrf). The global customer CSRF check is switched off for these
 * routes (csrf: false) because an admin may also be logged in as a customer in the same browser.
 * Until a one-time password is changed, every call except me / password / logout answers 403.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OrgError } from '../orgs/service.js';
import type { Admin } from './service.js';
import { AdminAuth, type AdminSession } from './auth.js';
import { readCookie } from '../accounts/routes.js';
import { shellFor, CSP } from '../dashboard/routes.js';

export const adminCookieName = (secure: boolean) => secure ? '__Host-tp_admin' : 'tp_admin';
const PAGES = ['/admin', '/admin/login', '/admin/password', '/admin/users', '/admin/users/:id', '/admin/orgs', '/admin/orgs/:id', '/admin/runs', '/admin/runs/:id',
  '/admin/admins', '/admin/audit'];

declare module 'fastify' {
  interface FastifyRequest { adminSession?: AdminSession | null; adminToken?: string; }
}

export async function adminRoutes(app: FastifyInstance, admin: Admin, auth: AdminAuth, o: { secureCookies: boolean }) {
  const name = adminCookieName(o.secureCookies);
  const cookie = (reply: FastifyReply, value: string, clear = false) => reply.header('set-cookie',
    `${name}=${value}; Path=/; HttpOnly; SameSite=Strict${clear ? '; Max-Age=0' : ''}${o.secureCookies ? '; Secure' : ''}`);
  const noCsrf = { config: { csrf: false } };
  const shell = shellFor('admin.js', 'TestPilot Admin', '/admin');
  for (const p of PAGES) app.get(p, async (_req, reply) => reply.header('content-type', 'text/html; charset=utf-8').header('content-security-policy', CSP)
    .header('x-frame-options', 'DENY').header('cross-origin-opener-policy', 'same-origin').header('x-robots-tag', 'noindex, nofollow').send(shell));

  const load = async (req: FastifyRequest) => {
    if (req.adminSession !== undefined) return req.adminSession;
    req.adminToken = readCookie(req.headers.cookie, name);
    req.adminSession = req.adminToken ? await auth.session(req.adminToken) : null;
    return req.adminSession;
  };
  const csrfOk = (req: FastifyRequest, s: AdminSession) => req.method === 'GET' || req.headers['x-admin-csrf'] === s.csrfToken;
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message });
    throw e;
  };
  /** Admin-only handler: 404 without an admin session, 403 on a bad CSRF token or while a one-time password is unchanged. */
  const run = (fn: (s: AdminSession, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>, gate = true) => async (req: FastifyRequest, reply: FastifyReply) => {
    const s = await load(req);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    if (!csrfOk(req, s)) return reply.code(403).send({ error: 'bad_csrf_token' });
    if (gate && s.mustChangePassword) return reply.code(403).send({ error: 'password_change_required', message: 'Change your one-time password first.' });
    try { return await fn(s, req, reply); } catch (e) { return fail(reply, e); }
  };
  const p = (req: FastifyRequest) => req.params as Record<string, string>;
  const q = (req: FastifyRequest) => req.query as Record<string, unknown>;
  const b = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const GET = (url: string, fn: Parameters<typeof run>[0], gate = true) => app.get(url, run(fn, gate));
  const POST = (url: string, fn: Parameters<typeof run>[0], gate = true) => app.post(url, noCsrf, run(fn, gate));

  // ---------- login / session ----------
  app.post('/admin/api/login', noCsrf, async (req, reply) => {
    const body = b(req);
    const r = await auth.login(body.email, body.password, body.code, req.ip);
    if (!r.ok) {
      await admin.audit(r.email || '(none)', 'admin_login_failed', null, null, { ip: req.ip, why: r.error });
      if (r.error === 'rate_limited') return reply.code(429).header('retry-after', '900').send({ error: r.error, message: 'Too many failed attempts. Wait 15 minutes.' });
      if (r.error === 'busy') return reply.code(503).header('retry-after', '5').send({ error: r.error, message: 'Too busy right now. Try again in a moment.' });
      return reply.code(401).send({ error: 'invalid', message: 'Wrong email, password or code.' });
    }
    const old = readCookie(req.headers.cookie, name);
    if (old) await auth.logout(old);   // never reuse a session across logins
    cookie(reply, r.token);
    await admin.audit(r.session.email, 'admin_login', 'admin', r.session.adminId, { ip: req.ip });
    return { email: r.session.email, csrfToken: r.session.csrfToken, mustChangePassword: r.session.mustChangePassword };
  });
  app.get('/admin/api/me', async (req, reply) => {
    const s = await load(req);
    if (!s) return reply.code(401).send({ error: 'login_required' });
    return { email: s.email, csrfToken: s.csrfToken, mustChangePassword: s.mustChangePassword };
  });
  POST('/admin/api/logout', async (s, req, reply) => { await auth.logout(req.adminToken); cookie(reply, '', true); await admin.audit(s.email, 'admin_logout', 'admin', s.adminId); return reply.code(204).send(); }, false);
  POST('/admin/api/me/password', async (s, req) => {
    await auth.changePassword(s, b(req).current, b(req).next, req.adminToken!);
    await admin.audit(s.email, 'admin_change_password', 'admin', s.adminId);
    return { changed: true };
  }, false);

  // ---------- SCOPE-12/13 ----------
  GET('/admin/api/overview', () => admin.overview());
  GET('/admin/api/users', (s, req) => admin.listUsers(s.email, q(req)));
  GET('/admin/api/users.csv', async (s, _req, reply) => reply.header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="testpilot-users-${new Date().toISOString().slice(0, 10)}.csv"`).send(await admin.usersCsv(s.email)));
  GET('/admin/api/users/:id', (s, req) => admin.user(s.email, p(req).id));
  POST('/admin/api/users/:id/suspend', (s, req) => admin.setUserSuspended(s.email, p(req).id, true, b(req).reason));
  POST('/admin/api/users/:id/unsuspend', (s, req) => admin.setUserSuspended(s.email, p(req).id, false, b(req).reason));
  GET('/admin/api/orgs', (s, req) => admin.searchOrgs(s.email, q(req).q));
  GET('/admin/api/orgs/:id', (s, req) => admin.org(s.email, p(req).id));
  POST('/admin/api/orgs/:id/suspend', (s, req) => admin.setOrgSuspended(s.email, p(req).id, true, b(req).reason));
  POST('/admin/api/orgs/:id/unsuspend', (s, req) => admin.setOrgSuspended(s.email, p(req).id, false, b(req).reason));
  POST('/admin/api/orgs/:id/plan', (s, req) => admin.setPlan(s.email, p(req).id, b(req).plan, b(req).reason));
  GET('/admin/api/invite-codes', () => admin.inviteCodes());
  POST('/admin/api/invite-codes', (s, req) => admin.createInviteCode(s.email, b(req)));
  POST('/admin/api/invite-codes/:code/disable', (s, req) => admin.setInviteCodeActive(s.email, p(req).code, false));
  POST('/admin/api/invite-codes/:code/enable', (s, req) => admin.setInviteCodeActive(s.email, p(req).code, true));
  GET('/admin/api/audit', (_s, req) => admin.auditLog(q(req).before));

  // ---------- SCOPE-14: account controls, deletion, activity ----------
  POST('/admin/api/users/:id/logout', (s, req) => admin.logoutUser(s.email, p(req).id, b(req).reason));
  POST('/admin/api/users/:id/password-reset', (s, req) => admin.sendPasswordReset(s.email, p(req).id, b(req).reason));
  POST('/admin/api/users/:id/confirm-email', (s, req) => admin.confirmEmail(s.email, p(req).id, b(req).reason));
  POST('/admin/api/users/:id/delete', (s, req) => admin.deleteUser(s.email, p(req).id, b(req).confirm, b(req).reason));
  POST('/admin/api/orgs/:id/members/:userId/role', (s, req) => admin.setMemberRole(s.email, p(req).id, p(req).userId, b(req).role, b(req).reason));
  POST('/admin/api/orgs/:id/delete', (s, req) => admin.deleteOrg(s.email, p(req).id, b(req).confirm, b(req).reason));
  GET('/admin/api/runs', (s, req) => admin.runs(s.email, q(req)));
  GET('/admin/api/runs/:id', (s, req) => admin.run(s.email, p(req).id));

  // ---------- SCOPE-14: admins ----------
  const reason = (v: unknown) => {
    const r = typeof v === 'string' ? v.trim() : '';
    if (r.length < 5 || r.length > 500) throw new OrgError('bad_request', 400, 'Give a reason (5-500 characters). It goes in the audit log.');
    return r;
  };
  const adminId = (v: string) => { if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) throw new OrgError('not_found', 404, 'No such admin.'); return v; };
  GET('/admin/api/admins', async () => ({ admins: await auth.list() }));
  POST('/admin/api/admins', async (s, req) => {
    const why = reason(b(req).reason);
    const c = await auth.create(b(req).email, s.email);
    await admin.audit(s.email, 'create_admin', 'admin', c.id, { reason: why, email: c.email });
    return c;   // the one-time password and setup key are shown once, never stored in clear
  });
  POST('/admin/api/admins/:id/disable', async (s, req) => {
    const why = reason(b(req).reason), id = adminId(p(req).id);
    const r = await auth.setDisabled(s.adminId, id, true);
    await admin.audit(s.email, 'disable_admin', 'admin', id, { reason: why, email: r.email });
    return r;
  });
  POST('/admin/api/admins/:id/enable', async (s, req) => {
    const why = reason(b(req).reason), id = adminId(p(req).id);
    const r = await auth.setDisabled(s.adminId, id, false);
    await admin.audit(s.email, 'enable_admin', 'admin', id, { reason: why, email: r.email });
    return r;
  });
  POST('/admin/api/admins/:id/reset', async (s, req) => {
    const why = reason(b(req).reason), id = adminId(p(req).id);
    if (id === s.adminId) throw new OrgError('forbidden', 403, 'Change your own password from "My password". Another admin can reset your authenticator.');
    const c = await auth.reset({ id });
    await admin.audit(s.email, 'reset_admin', 'admin', id, { reason: why, email: c.email });
    return c;
  });
}
