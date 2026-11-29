/** Phase 12 routes. Any member can read; only owners change schedules, alert channels and uptime checks. Badge is public by token. */
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import type { OrgAccess } from '../orgs/routes.js';
import { OrgError } from '../orgs/service.js';
import type { AlwaysOn } from './service.js';

export async function alwaysOnRoutes(app: FastifyInstance, db: Db, ao: AlwaysOn, orgAccess: OrgAccess) {
  const h = (role: 'owner' | undefined, fn: (a: { orgId: string; userId: string }, p: any, req: any, reply: any) => Promise<unknown>) => async (req: any, reply: any) => {
    const a = await orgAccess(req, reply, role); if (!a) return;
    try { return await fn(a, req.params, req, reply); } catch (e) { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  };
  const P = '/orgs/:orgId/projects/:pid';
  app.get(P + '/schedule', h(undefined, (a, p) => ao.getSchedule(a.orgId, p.pid).then(s => ({ schedule: s }))));
  app.put(P + '/schedule', { bodyLimit: 1024 }, h('owner', (a, p, req) => ao.setSchedule(a.orgId, p.pid, a.userId, (req.body ?? {}).everyMinutes ?? null).then(s => ({ schedule: s }))));
  app.get(P + '/alerts', h(undefined, (a, p) => ao.listChannels(a.orgId, p.pid).then(c => ({ channels: c }))));
  app.post(P + '/alerts', { bodyLimit: 4096 }, h('owner', (a, p, req) => ao.addChannel(a.orgId, p.pid, req.body)));
  app.post(P + '/alerts/:id/test', h('owner', async (a, p, _r, reply) => { await ao.testChannel(a.orgId, p.pid, p.id); return reply.code(202).send({ queued: true }); }));
  app.delete(P + '/alerts/:id', h('owner', async (a, p, _r, reply) => (await ao.removeChannel(a.orgId, p.pid, p.id)) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' })));
  app.get(P + '/uptime', h(undefined, (a, p) => ao.listUptime(a.orgId, p.pid).then(c => ({ checks: c }))));
  app.post(P + '/uptime', { bodyLimit: 4096 }, h('owner', async (a, p, req) => {
    const url = (await db.query(`SELECT config->>'url' AS url FROM projects WHERE id = $1 AND org_id = $2`, [p.pid, a.orgId])).rows[0]?.url;
    if (!url) throw new OrgError('not_found', 404, 'not found'); return ao.addUptime(a.orgId, p.pid, req.body, url); }));
  app.get(P + '/uptime/:id', h(undefined, (a, p) => ao.uptimeHistory(a.orgId, p.pid, p.id)));
  app.delete(P + '/uptime/:id', h('owner', async (a, p, _r, reply) => (await ao.removeUptime(a.orgId, p.pid, p.id)) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' })));
  app.post(P + '/badge', h('owner', async (a, p, req) => ({ token: await ao.badgeToken(a.orgId, p.pid, !!(req.body ?? {}).rotate) })));
  app.get('/badge/:token', async (req, reply) => {
    const t = String((req.params as any).token ?? '').replace(/\.svg$/, '');
    const svg = await ao.badge(t); if (!svg) return reply.code(404).send({ error: 'not_found' });
    return reply.header('content-type', 'image/svg+xml').header('cache-control', 'public, max-age=300').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'").send(svg);
  });
}
