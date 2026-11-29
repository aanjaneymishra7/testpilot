/**
 * /orgs/* routes. Access rule used by every org-scoped route (also in later steps):
 *   not logged in -> 401;  not a member (or malformed id) -> 404, identical to "doesn't exist";  member lacking the role -> 403.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Orgs, OrgError, type Role } from './service.js';

export type OrgAccess = (req: FastifyRequest, reply: FastifyReply, need?: Role) => Promise<{ orgId: string; role: Role; userId: string } | undefined>;

export function makeOrgAccess(orgs: Orgs): OrgAccess {
  return async (req, reply, need = 'member') => {
    if (!req.session) { reply.code(401).send({ error: 'not_logged_in' }); return undefined; }
    const orgId = String((req.params as any).orgId ?? '');
    const acc = await orgs.access(req.session.userId, orgId);
    if (!acc) { reply.code(404).send({ error: 'not_found' }); return undefined; }
    if (acc.suspended) { reply.code(403).send({ error: 'org_suspended', message: 'This organisation is suspended. Contact TestPilot support.' }); return undefined; }
    const role = acc.role;
    if (need === 'owner' && role !== 'owner') { reply.code(403).send({ error: 'owner_only', message: 'Only an owner can do this' }); return undefined; }
    return { orgId, role, userId: req.session.userId };
  };
}

export async function orgRoutes(app: FastifyInstance, orgs: Orgs, access: OrgAccess) {
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message });
    throw e;
  };
  const b = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  app.post('/orgs', async (req, reply) => {
    if (!req.session) return reply.code(401).send({ error: 'not_logged_in' });
    try { return reply.code(201).send(await orgs.create(req.session.userId, b(req).name)); } catch (e) { return fail(reply, e); }
  });

  app.get('/orgs', async (req, reply) => req.session ? orgs.listMine(req.session.userId) : reply.code(401).send({ error: 'not_logged_in' }));

  app.get('/orgs/:orgId', async (req, reply) => {
    const a = await access(req, reply); if (!a) return;
    return { ...(await orgs.get(a.orgId)), role: a.role };
  });

  app.patch('/orgs/:orgId', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    try { await orgs.rename(a.orgId, b(req).name); return { ...(await orgs.get(a.orgId)), role: a.role }; } catch (e) { return fail(reply, e); }
  });

  app.delete('/orgs/:orgId', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    try { await orgs.delete(a.orgId, b(req).confirmName); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.get('/orgs/:orgId/members', async (req, reply) => {
    const a = await access(req, reply); if (!a) return;
    return orgs.members(a.orgId);
  });

  app.patch('/orgs/:orgId/members/:userId', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    try { await orgs.changeRole(a.orgId, String((req.params as any).userId), b(req).role); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  // Owners remove anyone; members may only remove themselves (leave).
  app.delete('/orgs/:orgId/members/:userId', async (req, reply) => {
    const target = String((req.params as any).userId);
    const a = await access(req, reply, target === req.session?.userId ? 'member' : 'owner'); if (!a) return;
    try { await orgs.removeMember(a.orgId, target); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });

  app.post('/orgs/:orgId/invites', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    try { return reply.code(201).send(await orgs.invite(a.orgId, a.userId, b(req).email, b(req).role ?? 'member')); } catch (e) { return fail(reply, e); }
  });

  app.get('/orgs/:orgId/invites', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    return orgs.listInvites(a.orgId);
  });

  app.delete('/orgs/:orgId/invites/:inviteId', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    return (await orgs.revokeInvite(a.orgId, String((req.params as any).inviteId))) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/invites/preview', async (req, reply) => {
    if (!req.session) return reply.code(401).send({ error: 'not_logged_in' });
    const p = await orgs.previewInvite(b(req).token, req.session.email);
    return p ?? reply.code(400).send({ error: 'invalid_invite', message: 'This invite is invalid or has expired' });
  });

  app.post('/invites/accept', async (req, reply) => {
    if (!req.session) return reply.code(401).send({ error: 'not_logged_in', message: 'Log in or sign up with the invited email address, then open the link again' });
    try { return await orgs.acceptInvite(b(req).token, req.session.userId, req.session.email); } catch (e) { return fail(reply, e); }
  });
}
