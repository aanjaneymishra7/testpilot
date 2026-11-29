/**
 * Key management (dashboard, session + CSRF):  POST/GET /orgs/:orgId/keys, DELETE /orgs/:orgId/keys/:keyId
 * Key-authenticated API: everything under /v1/* (no cookies involved, so no CSRF).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiKeys, presentedKey, type KeyIdentity } from './service.js';
import { OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';

declare module 'fastify' { interface FastifyRequest { apiKey?: KeyIdentity; } }

export type KeyAccess = (req: FastifyRequest, reply: FastifyReply) => Promise<KeyIdentity | undefined>;

export function makeKeyAccess(keys: ApiKeys): KeyAccess {
  return async (req, reply) => {
    const r = await keys.authenticate(presentedKey(req.headers as any), req.ip);
    if (r === 'rate_limited') { reply.code(429).header('retry-after', '900').send({ error: 'too_many_failed_attempts' }); return undefined; }
    if (r === 'suspended') { reply.code(403).send({ error: 'org_suspended', message: 'This organisation is suspended. Contact TestPilot support.' }); return undefined; }
    if (r === 'invalid') { reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'invalid_api_key', message: 'Send a valid key as "Authorization: Bearer tp_live_..."' }); return undefined; }
    req.apiKey = r;
    return r;
  };
}

export async function keyRoutes(app: FastifyInstance, keys: ApiKeys, orgAccess: OrgAccess, keyAccess: KeyAccess) {
  app.post('/orgs/:orgId/keys', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    try { return reply.code(201).send(await keys.create(a.orgId, a.userId, (req.body as any)?.name)); }
    catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  });
  app.get('/orgs/:orgId/keys', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    return keys.list(a.orgId);
  });
  app.delete('/orgs/:orgId/keys/:keyId', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    return (await keys.revoke(a.orgId, String((req.params as any).keyId))) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });

  app.get('/v1/whoami', async (req, reply) => {
    const k = await keyAccess(req, reply); if (!k) return;
    const d = await keys.describe(k);
    return d ?? reply.code(401).send({ error: 'invalid_api_key' });
  });
}
