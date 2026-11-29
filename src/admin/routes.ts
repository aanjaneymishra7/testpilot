/**
 * SCOPE-12: super-admin API, /admin/api/*.
 * Admin = a logged-in BROWSER session (cookie; API keys never carry a session) whose email is verified and listed in
 * TP_SUPER_ADMINS. Anyone else gets 404, as if the area didn't exist. POSTs also need the CSRF token (global hook).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OrgError } from '../orgs/service.js';
import type { Admin } from './service.js';

export async function adminRoutes(app: FastifyInstance, admin: Admin) {
  const who = (req: FastifyRequest, reply: FastifyReply): string | undefined => {
    const s = req.session;
    if (!s || !s.emailVerified || !admin.isSuperAdminEmail(s.email)) { reply.code(404).send({ error: 'not_found' }); return undefined; }
    reply.header('cache-control', 'no-store');
    return s.email;
  };
  const run = (fn: (email: string, req: FastifyRequest) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    const email = who(req, reply); if (!email) return;
    try { return await fn(email, req); }
    catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  };
  const p = (req: FastifyRequest) => req.params as Record<string, string>;
  const q = (req: FastifyRequest) => req.query as Record<string, unknown>;
  const b = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  app.get('/admin/api/overview', run(() => admin.overview()));
  app.get('/admin/api/users', run((e, req) => admin.searchUsers(e, q(req).q)));
  app.get('/admin/api/users/:id', run((e, req) => admin.user(e, p(req).id)));
  app.post('/admin/api/users/:id/suspend', run((e, req) => admin.setUserSuspended(e, p(req).id, true, b(req).reason)));
  app.post('/admin/api/users/:id/unsuspend', run((e, req) => admin.setUserSuspended(e, p(req).id, false, b(req).reason)));
  app.get('/admin/api/orgs', run((e, req) => admin.searchOrgs(e, q(req).q)));
  app.get('/admin/api/orgs/:id', run((e, req) => admin.org(e, p(req).id)));
  app.post('/admin/api/orgs/:id/suspend', run((e, req) => admin.setOrgSuspended(e, p(req).id, true, b(req).reason)));
  app.post('/admin/api/orgs/:id/unsuspend', run((e, req) => admin.setOrgSuspended(e, p(req).id, false, b(req).reason)));
  app.post('/admin/api/orgs/:id/plan', run((e, req) => admin.setPlan(e, p(req).id, b(req).plan, b(req).reason)));
  app.get('/admin/api/invite-codes', run(() => admin.inviteCodes()));
  app.post('/admin/api/invite-codes', run((e, req) => admin.createInviteCode(e, b(req))));
  app.post('/admin/api/invite-codes/:code/disable', run((e, req) => admin.setInviteCodeActive(e, p(req).code, false)));
  app.post('/admin/api/invite-codes/:code/enable', run((e, req) => admin.setInviteCodeActive(e, p(req).code, true)));
  app.get('/admin/api/audit', run((_e, req) => admin.auditLog(q(req).before)));
}
