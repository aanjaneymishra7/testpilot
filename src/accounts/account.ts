/**
 * SCOPE-12: the Account page API (/account/*), for the logged-in person only. Browser session + CSRF (global hook);
 * API keys never reach these (they carry no session).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/db.js';
import type { Accounts } from './service.js';

export async function accountRoutes(app: FastifyInstance, accounts: Accounts, _db: Db) {
  const s = (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.session) { reply.code(401).send({ error: 'not_logged_in' }); return undefined; }
    reply.header('cache-control', 'no-store');
    return req.session;
  };
  const b = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  app.get('/account', async (req, reply) => { const me = s(req, reply); if (!me) return; return accounts.account(me.userId, req.sessionToken); });

  app.post('/account/password', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    const r = await accounts.changePassword(me.userId, me.email, b(req).currentPassword, b(req).newPassword, req.sessionToken);
    if (!r.ok) return reply.code(r.status).send({ error: r.error, message: r.message });
    return { message: r.loggedOut ? `Password changed. ${r.loggedOut} other device${r.loggedOut === 1 ? ' was' : 's were'} logged out.` : 'Password changed.' };
  });

  app.post('/account/sessions/:id/logout', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    return (await accounts.revokeSession(me.userId, (req.params as any).id)) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/account/logout-others', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    const n = await accounts.logoutOthers(me.userId, req.sessionToken);
    return { message: n ? `Logged out ${n} other device${n === 1 ? '' : 's'}.` : 'No other devices were logged in.' };
  });

  app.post('/account/delete', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    const r = await accounts.deleteAccount(me.userId, me.email, b(req).confirmEmail, b(req).password);
    if (!r.ok) return reply.code(r.status).send({ error: r.error, message: r.message });
    return { message: 'Your account was deleted.', deletedOrgs: r.deletedOrgs };
  });
}
