/** /orgs/:orgId/domains: owners add / verify / remove; members can see status and instructions. */
import type { FastifyInstance } from 'fastify';
import { Domains } from './service.js';
import { OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';

export async function domainRoutes(app: FastifyInstance, domains: Domains, access: OrgAccess) {
  const fail = (reply: any, e: unknown) => { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; };
  app.post('/orgs/:orgId/domains', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    const b = (req.body ?? {}) as any;
    try { return reply.code(201).send(await domains.add(a.orgId, b.host, b.includeSubdomains)); } catch (e) { return fail(reply, e); }
  });
  app.get('/orgs/:orgId/domains', async (req, reply) => {
    const a = await access(req, reply); if (!a) return;
    return domains.list(a.orgId);
  });
  app.post('/orgs/:orgId/domains/:domainId/verify', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    try { return await domains.verify(a.orgId, String((req.params as any).domainId)); } catch (e) { return fail(reply, e); }
  });
  app.delete('/orgs/:orgId/domains/:domainId', async (req, reply) => {
    const a = await access(req, reply, 'owner'); if (!a) return;
    return (await domains.remove(a.orgId, String((req.params as any).domainId))) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });
}
