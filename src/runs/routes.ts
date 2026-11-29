/**
 * Run routes, twice over the same service:
 *   dashboard (session + CSRF):  /orgs/:orgId/runs...
 *   API (key):                   /v1/runs...            (the key decides the org)
 * Any member of the org can start, read, cancel and delete runs (runs are team data).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Runs } from './service.js';
import { OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { KeyAccess } from '../keys/routes.js';

export async function runRoutes(app: FastifyInstance, runs: Runs, orgAccess: OrgAccess, keyAccess: KeyAccess) {
  const waiting = new Map<string, number>();   // simultaneous ?wait requests per org
  type Who = { orgId: string; actor: { userId?: string; keyId?: string } };
  const viaSession = async (req: FastifyRequest, reply: FastifyReply): Promise<Who | undefined> => {
    const a = await orgAccess(req, reply); return a && { orgId: a.orgId, actor: { userId: a.userId } };
  };
  const viaKey = async (req: FastifyRequest, reply: FastifyReply): Promise<Who | undefined> => {
    const k = await keyAccess(req, reply); return k && { orgId: k.orgId, actor: { keyId: k.keyId } };
  };
  const fail = (reply: FastifyReply, e: unknown) => { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; };
  const id = (req: FastifyRequest) => String((req.params as any).runId ?? '');

  for (const [base, who] of [['/orgs/:orgId/runs', viaSession], ['/v1/runs', viaKey]] as const) {
    app.post(base, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      try { return reply.code(202).send(await runs.create(w.orgId, w.actor, req.body)); } catch (e) { return fail(reply, e); }
    });
    app.get(base, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      const q = req.query as any;
      return runs.list(w.orgId, { limit: q?.limit, before: q?.before });
    });
    app.get(`${base}/:runId`, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      // ?wait=N (CI): hold the request up to N seconds (max 120) until the run is finished
      // at most 5 simultaneous waits per org (more just get the current state at once), polled every 2 s
      let waitS = Math.min(Math.max(Number((req.query as any)?.wait) || 0, 0), 120);
      const busy = waiting.get(w.orgId) ?? 0;
      if (waitS && busy >= 5) waitS = 0;
      if (waitS) waiting.set(w.orgId, busy + 1);
      try {
      const until = Date.now() + waitS * 1000;
      for (;;) {
        const r = await runs.get(w.orgId, id(req));
        if (!r) return reply.code(404).send({ error: 'not_found' });
        // A project run is only done once its baseline verdict exists (the comparison runs right after the results).
        const done = !['queued', 'running'].includes(r.status) && (!r.project_id || r.verdict || ['error', 'cancelled'].includes(r.status));
        if (done || Date.now() >= until || req.raw.destroyed) return r;
        await new Promise(res => setTimeout(res, 2000));
      }
      } finally { if (waitS) { const n = (waiting.get(w.orgId) ?? 1) - 1; n > 0 ? waiting.set(w.orgId, n) : waiting.delete(w.orgId); } }
    });
    app.post(`${base}/:runId/cancel`, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      const r = await runs.cancel(w.orgId, id(req));
      return r === null ? reply.code(404).send({ error: 'not_found' }) : { status: r };
    });
    app.delete(`${base}/:runId`, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      const r = await runs.delete(w.orgId, id(req));
      if (r === null) return reply.code(404).send({ error: 'not_found' });
      if (r === 'in_progress') return reply.code(409).send({ error: 'run_in_progress', message: 'Cancel the run first, or wait for it to finish' });
      return reply.code(204).send();
    });
    app.get(`${base}/:runId/files/*`, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      const f = await runs.openFile(w.orgId, id(req), String((req.params as any)['*'] ?? ''));
      if (!f) return reply.code(404).send({ error: 'not_found' });
      reply.raw.on('close', f.close);
      // Downloaded, never rendered on our origin: a hostile site's content can't run script in the dashboard.
      return reply.header('content-type', f.contentType).header('content-length', f.size)
        .header('content-disposition', 'attachment').header('content-security-policy', "default-src 'none'; sandbox").send(f.stream);
    });
  }
}
