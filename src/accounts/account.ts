/**
 * SCOPE-12/15: the Account and Settings API (/account/*), for the logged-in person only. Browser session + CSRF (global hook);
 * API keys never reach these (they carry no session).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/db.js';
import type { Accounts } from './service.js';
import { UserSettings, SettingsError } from './settings.js';

export async function accountRoutes(app: FastifyInstance, accounts: Accounts, db: Db) {
  const settings = new UserSettings(db);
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

  // ---------- SCOPE-15 ----------
  app.get('/account/settings', async (req, reply) => { const me = s(req, reply); if (!me) return; return settings.get(me.userId); });
  app.patch('/account/settings', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    try { return await settings.update(me.userId, req.body); }
    catch (e) { if (e instanceof SettingsError) return reply.code(400).send({ error: 'bad_setting', message: e.message }); throw e; }
  });
  /** "Email me a reset link": for someone logged in who has forgotten their current password. Same limits as the public form. */
  app.post('/account/password-reset-link', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    const r = await accounts.forgotPassword(me.email);
    if (r === 'limited') return reply.code(429).send({ error: 'rate_limited', message: 'We already sent several links recently. Check your inbox (and spam), or try again in an hour.' });
    return { message: `We sent a reset link to ${me.email}. It works once, for 1 hour.` };
  });

  app.post('/account/delete', async (req, reply) => {
    const me = s(req, reply); if (!me) return;
    const r = await accounts.deleteAccount(me.userId, me.email, b(req).confirmEmail, b(req).password);
    if (!r.ok) return reply.code(r.status).send({ error: r.error, message: r.message });
    return { message: 'Your account was deleted.', deletedOrgs: r.deletedOrgs };
  });
}
