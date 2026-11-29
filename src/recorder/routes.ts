/** Phase 10 step 2: recorder API. Members of the org; a session belongs to the user who started it. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { OrgAccess } from '../orgs/routes.js';
import { UUID } from '../orgs/service.js';
import { Recorder, RecorderError, type Action } from './recorder.js';

const ActionBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('click'), x: z.number().finite(), y: z.number().finite() }).strict(),
  z.object({ kind: z.literal('type'), text: z.string().max(500), secret: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('select'), option: z.string().max(100) }).strict(),
  z.object({ kind: z.literal('check'), text: z.string().max(200) }).strict(),
  z.object({ kind: z.literal('goto'), path: z.string().max(2000) }).strict(),
  z.object({ kind: z.literal('scroll'), dy: z.number().finite() }).strict(),
  z.object({ kind: z.literal('undo') }).strict(),
  z.object({ kind: z.literal('back') }).strict(),
]);

export async function recorderRoutes(app: FastifyInstance, db: Db, rec: Recorder, orgAccess: OrgAccess) {
  const fail = (reply: any, e: unknown) => { if (e instanceof RecorderError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; };
  const sid = (req: any, reply: any) => { const v = String(req.params.sid ?? ''); if (!UUID.test(v)) { reply.code(404).send({ error: 'not_found' }); return null; } return v; };
  app.get('/orgs/:orgId/recorder', async (req, reply) => { const a = await orgAccess(req, reply); if (!a) return; return { enabled: rec.enabled }; });
  app.post('/orgs/:orgId/projects/:pid/recorder', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const pid = String((req.params as any).pid ?? ''); if (!UUID.test(pid)) return reply.code(404).send({ error: 'not_found' });
    const url = (await db.query(`SELECT config->>'url' AS url FROM projects WHERE id = $1 AND org_id = $2`, [pid, a.orgId])).rows[0]?.url;
    if (!url) return reply.code(404).send({ error: 'not_found' });
    try { return await rec.start(a.orgId, a.userId, pid, url); } catch (e) { return fail(reply, e); }
  });
  app.get('/orgs/:orgId/recorder/:sid', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return; const id = sid(req, reply); if (!id) return;
    try { return rec.state(rec.get(id, a.orgId, a.userId)); } catch (e) { return fail(reply, e); }
  });
  app.get('/orgs/:orgId/recorder/:sid/frame', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return; const id = sid(req, reply); if (!id) return;
    try { const img = await rec.frame(rec.get(id, a.orgId, a.userId)); return reply.header('content-type', 'image/jpeg').header('cache-control', 'no-store').send(img); }
    catch (e) { if (e instanceof RecorderError) return fail(reply, e); return reply.code(502).send({ error: 'frame_failed' }); }
  });
  app.post('/orgs/:orgId/recorder/:sid', { bodyLimit: 4 * 1024 }, async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return; const id = sid(req, reply); if (!id) return;
    const p = ActionBody.safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'bad_request', message: 'Unknown recorder action.' });
    try { return await rec.act(rec.get(id, a.orgId, a.userId), p.data as Action); } catch (e) { return fail(reply, e); }
  });
  app.delete('/orgs/:orgId/recorder/:sid', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return; const id = sid(req, reply); if (!id) return;
    try { rec.get(id, a.orgId, a.userId); await rec.stop(id); return reply.code(204).send(); } catch (e) { return fail(reply, e); }
  });
}
