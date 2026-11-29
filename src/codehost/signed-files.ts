/**
 * Phase 15: signed, expiring public links to a run's VISUAL DIFF images, so PR comments can show them (GitHub fetches
 * images through its own proxy and can't log in). Only *-diff.png / visual PNGs registered in run_files; 7-day expiry;
 * HMAC over run + name + expiry. Opt-in per project (prScreenshots); never for fork PRs. (tested: test/phase1x-*.test.ts)
 */
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import type { SecretBox } from '../platform/secrets.js';
import { UUID } from '../orgs/service.js';
import { storageFor } from '../storage/storage.js';

const IMG = /^(visual|screenshots)\/[A-Za-z0-9._-]{1,200}\.png$|^[A-Za-z0-9._\/-]{1,200}-diff\.png$/;
export function signedFileUrl(box: SecretBox, appUrl: string, runId: string, name: string, now = Date.now()) {
  const exp = Math.floor(now / 1000) + 7 * 86400;
  return `${appUrl}/pub/files/${runId}/${name.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&sig=${box.mac(`${runId}|${name}|${exp}`)}`;
}
export async function signedFileRoutes(app: FastifyInstance, db: Db, box: SecretBox, outRoot: string) {
  app.get('/pub/files/:runId/*', async (req, reply) => {
    const { runId } = req.params as any; const name = String((req.params as any)['*'] ?? ''); const q = req.query as any;
    const exp = Number(q.exp); const sig = String(q.sig ?? '');
    if (!UUID.test(runId) || !IMG.test(name) || name.split('/').some(p => p === '..' || p === '.') || !Number.isInteger(exp) || exp < Date.now() / 1000) return reply.code(404).send({ error: 'not_found' });
    const want = Buffer.from(box.mac(`${runId}|${name}|${exp}`)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return reply.code(404).send({ error: 'not_found' });
    if (!(await db.query(`SELECT 1 FROM run_files WHERE run_id = $1 AND name = $2`, [runId, name])).rows[0]) return reply.code(404).send({ error: 'not_found' });
    const f = await storageFor(outRoot).open(`${runId}/${name}`); if (!f) return reply.code(404).send({ error: 'not_found' });
    f.stream.on('close', () => { void f.close(); });
    return reply.header('content-type', 'image/png').header('cache-control', 'private, max-age=3600').header('content-security-policy', "default-src 'none'; sandbox").header('x-robots-tag', 'noindex').send(f.stream);
  });
}
