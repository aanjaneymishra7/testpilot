/** Phase 10 step 3: import tests (preview only: the client saves them on the project). Nothing in the file is executed. */
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import type { OrgAccess } from '../orgs/routes.js';
import { UUID } from '../orgs/service.js';
import { importFile, ImportError, IMPORT_LIMITS } from './import.js';

export async function importRoutes(app: FastifyInstance, db: Db, orgAccess: OrgAccess) {
  app.post('/orgs/:orgId/projects/:pid/tests/import', { bodyLimit: Math.ceil(IMPORT_LIMITS.bytes * 1.4) + 4096 }, async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const pid = String((req.params as any).pid ?? ''); if (!UUID.test(pid)) return reply.code(404).send({ error: 'not_found' });
    if (!(await db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [pid, a.orgId])).rows[0]) return reply.code(404).send({ error: 'not_found' });
    const b = (req.body ?? {}) as any;
    if (typeof b.filename !== 'string' || b.filename.length > 200 || typeof b.content !== 'string' || !['utf8', 'base64'].includes(b.encoding ?? 'utf8'))
      return reply.code(400).send({ error: 'bad_request', message: 'Send { filename, content, encoding }.' });
    const buf = Buffer.from(b.content, b.encoding === 'base64' ? 'base64' : 'utf8');
    try { return importFile(b.filename, buf); }
    catch (e) { if (e instanceof ImportError) return reply.code(400).send({ error: 'bad_import', message: e.message }); return reply.code(400).send({ error: 'bad_import', message: 'The file could not be read.' }); }
  });
}
