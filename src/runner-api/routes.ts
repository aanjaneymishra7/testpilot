/**
 * Phase 14: self-hosted runner API (tested: test/phase1x-*.test.ts)
 * Owners create runner tokens (shown once, stored as sha256). The agent (scripts/runner-agent.ts) runs inside the
 * customer's network: it claims that org's queued runs marked selfHosted, sends heartbeats, and posts the result.
 * Cloud workers never claim selfHosted runs, and our servers never contact those targets. Results from the runner are
 * untrusted input: validated, size-capped and clipped. Files (screenshots, reports) stay on the runner's machine.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { SecretBox } from '../platform/secrets.js';
import { UUID } from '../orgs/service.js';
import { withTx } from '../db/db.js';

export const RUNNER_LIMITS = { perOrg: 10, findings: 2000, pages: 500, bodyBytes: 5 * 1024 * 1024 };
const hash = (t: string) => createHash('sha256').update(t).digest();
const SEV = new Set(['critical', 'major', 'minor', 'info']);
const TYPE = /^[a-z0-9-]{1,40}$/;

export async function runnerRoutes(app: FastifyInstance, db: Db, box: SecretBox, orgAccess: OrgAccess, onFinished?: (runId: string, orgId: string) => Promise<void>) {
  app.get('/orgs/:orgId/runners', async (req, reply) => { const a = await orgAccess(req, reply); if (!a) return;
    return { runners: (await db.query(`SELECT id, name, created_at, last_seen FROM runners WHERE org_id = $1 ORDER BY created_at`, [a.orgId])).rows }; });
  app.post('/orgs/:orgId/runners', { bodyLimit: 1024 }, async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return;
    const name = String((req.body as any)?.name ?? '').trim(); if (!/^[A-Za-z0-9 ._-]{1,60}$/.test(name)) return reply.code(400).send({ error: 'bad_request', message: 'Name: letters, numbers, spaces, . _ - (up to 60).' });
    if ((await db.query(`SELECT count(*)::int n FROM runners WHERE org_id = $1`, [a.orgId])).rows[0].n >= RUNNER_LIMITS.perOrg) return reply.code(400).send({ error: 'too_many', message: `At most ${RUNNER_LIMITS.perOrg} runners.` });
    const token = 'tp_runner_' + randomBytes(24).toString('base64url');
    const r = (await db.query(`INSERT INTO runners (org_id, name, token_hash, created_by) VALUES ($1,$2,$3,$4) RETURNING id, name`, [a.orgId, name, hash(token), a.userId])).rows[0];
    return reply.code(201).send({ ...r, token });   // shown once
  });
  app.delete('/orgs/:orgId/runners/:id', async (req, reply) => {
    const a = await orgAccess(req, reply, 'owner'); if (!a) return; const id = String((req.params as any).id);
    if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
    return (await db.query(`DELETE FROM runners WHERE id = $1 AND org_id = $2`, [id, a.orgId])).rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });

  const runner = async (req: any, reply: any) => {
    const t = /^Bearer (tp_runner_[A-Za-z0-9_-]{32})$/.exec(String(req.headers.authorization ?? ''))?.[1];
    if (!t) { reply.code(401).send({ error: 'unauthorised' }); return null; }
    const h = hash(t); const r = (await db.query(`SELECT id, org_id, token_hash FROM runners WHERE token_hash = $1`, [h])).rows[0];
    if (!r || !timingSafeEqual(r.token_hash, h)) { reply.code(401).send({ error: 'unauthorised' }); return null; }
    await db.query(`UPDATE runners SET last_seen = now() WHERE id = $1`, [r.id]);
    return r as { id: string; org_id: string };
  };
  app.post('/runner/v1/claim', async (req, reply) => {
    const r = await runner(req, reply); if (!r) return;
    const job = await withTx(db, async tx => (await tx.query(`UPDATE runs SET status = 'running', started_at = now(), heartbeat_at = now(), attempts = attempts + 1, worker_id = $2
      WHERE id = (SELECT id FROM runs WHERE org_id = $1 AND status = 'queued' AND config->>'selfHosted' = 'true'
        AND NOT EXISTS (SELECT 1 FROM orgs o WHERE o.id = $1 AND o.suspended_at IS NOT NULL) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, attempts, config, secrets_enc`, [r.org_id, 'runner:' + r.id])).rows[0]);
    if (!job) return reply.code(204).send();
    const secrets = job.secrets_enc ? box.open(job.id, job.secrets_enc) : {};
    return { id: job.id, attempts: job.attempts, config: job.config, secrets };
  });
  const own = async (r: { id: string; org_id: string }, id: string, attempts: number) =>
    UUID.test(id) && Number.isInteger(attempts) && !!(await db.query(`SELECT 1 FROM runs WHERE id = $1 AND org_id = $2 AND worker_id = $3 AND attempts = $4 AND status = 'running'`, [id, r.org_id, 'runner:' + r.id, attempts])).rows[0];
  app.post('/runner/v1/runs/:id/heartbeat', { bodyLimit: 1024 }, async (req, reply) => {
    const r = await runner(req, reply); if (!r) return; const id = String((req.params as any).id), at = Number((req.body as any)?.attempts);
    if (!(await own(r, id, at))) return reply.code(409).send({ error: 'not_yours' });
    const c = (await db.query(`UPDATE runs SET heartbeat_at = now() WHERE id = $1 RETURNING cancel_requested`, [id])).rows[0];
    return { cancel: !!c?.cancel_requested };
  });
  app.post('/runner/v1/runs/:id/finish', { bodyLimit: RUNNER_LIMITS.bodyBytes }, async (req, reply) => {
    const r = await runner(req, reply); if (!r) return; const b = (req.body ?? {}) as any; const id = String((req.params as any).id), at = Number(b.attempts);
    if (!(await own(r, id, at))) return reply.code(409).send({ error: 'not_yours' });
    const status = ['passed', 'failed', 'error'].includes(b.status) ? b.status : 'error';
    const findings = (Array.isArray(b.findings) ? b.findings : []).slice(0, RUNNER_LIMITS.findings).filter((f: any) => f && SEV.has(f.severity) && TYPE.test(String(f.type)) && typeof f.message === 'string');
    const pages = (Array.isArray(b.pagesVisited) ? b.pagesVisited : []).filter((p: any) => typeof p === 'string').slice(0, RUNNER_LIMITS.pages).map((p: string) => p.slice(0, 2000));
    const done = await withTx(db, async tx => {
      if (!(await tx.query(`SELECT 1 FROM runs WHERE id = $1 AND attempts = $2 AND status = 'running' FOR UPDATE`, [id, at])).rows[0]) return false;
      for (const f of findings) await tx.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1,$2,$3,$4,$5,$6)`, [id, r.org_id, f.severity, f.type, typeof f.url === 'string' ? f.url.slice(0, 2000) : null, f.message.slice(0, 4000)]);
      await tx.query(`UPDATE runs SET status = $3, summary = $4, error = $5, finished_at = now(), secrets_enc = NULL WHERE id = $1 AND attempts = $2`,
        [id, at, status, { pagesVisited: pages, runner: r.id, requestCount: Number(b.requestCount) || 0 }, typeof b.error === 'string' ? b.error.slice(0, 2000) : null]);
      return true;
    });
    if (!done) return reply.code(409).send({ error: 'not_yours' });
    await onFinished?.(id, r.org_id).catch(e => console.error(`[testpilot] after-run report failed for ${id}: ${e?.message ?? e}`));
    return { ok: true };
  });
}
