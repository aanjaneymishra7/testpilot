import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
/** Phase 6 step 4: linked repos per project (all hosts) for the dashboard; owners can unlink. Never returns tokens/secrets. */
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import { UUID } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';

const CI_SCRIPT = readFileSync(new URL('../../integrations/github-action/testpilot-ci.mjs', import.meta.url));
const CI_SHA = createHash('sha256').update(CI_SCRIPT).digest('hex');

export async function codeHostRoutes(app: FastifyInstance, db: Db, orgAccess: OrgAccess) {
  // The CI script for GitLab CI / Bitbucket Pipelines templates: public, static, versioned with the server. Pin it by sha256.
  app.get('/ci/testpilot-ci.mjs', async (_req, reply) => reply.header('content-type', 'text/javascript; charset=utf-8').header('x-content-sha256', CI_SHA).header('cache-control', 'no-cache').send(CI_SCRIPT));
  app.get('/orgs/:orgId/projects/:projectId/links', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const pid = String((req.params as any).projectId); if (!UUID.test(pid)) return reply.code(404).send({ error: 'not_found' });
    const gh = (await db.query(`SELECT repo_id::text AS id, repo_full_name AS repo, created_at FROM repo_links WHERE project_id = $1 AND org_id = $2`, [pid, a.orgId]).catch(() => ({ rows: [] as any[] }))).rows;
    const other = (await db.query(`SELECT id::text, host, repo_name AS repo, base_url, created_at FROM host_links WHERE project_id = $1 AND org_id = $2 ORDER BY created_at`, [pid, a.orgId])).rows;
    return { links: [...gh.map((r: any) => ({ host: 'github', id: r.id, repo: r.repo, linkedAt: r.created_at ?? null })),
      ...other.map((r: any) => ({ host: r.host, id: r.id, repo: r.repo, ...(r.host === 'gitlab' ? { baseUrl: r.base_url } : {}), linkedAt: r.created_at }))] };
  });
  app.delete('/orgs/:orgId/projects/:projectId/links/:host/:id', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    const { projectId, host, id } = req.params as any;
    if (!UUID.test(projectId)) return reply.code(404).send({ error: 'not_found' });
    const r = host === 'github' && /^[0-9]{1,18}$/.test(id) ? await db.query(`DELETE FROM repo_links WHERE repo_id = $1 AND project_id = $2 AND org_id = $3`, [id, projectId, a.orgId])
      : (host === 'gitlab' || host === 'bitbucket') && UUID.test(id) ? await db.query(`DELETE FROM host_links WHERE host = $1 AND id = $2 AND project_id = $3 AND org_id = $4`, [host, id, projectId, a.orgId]) : { rowCount: 0 };
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });
}
