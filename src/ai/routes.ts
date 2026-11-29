/** Phase 9: AI routes. Members of the org only; rate-limited per org (counted in the database, works across servers). */
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import { UUID } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';
import { AiError, type AiClient } from './provider.js';
import { improveInstructions, IMPROVE_LIMITS } from './improve.js';
import { makePlan, PlanError, PLAN_LIMITS } from './plan.js';
import { JOURNEY_LIMITS } from './journey.js';

/** Records one AI call for the org; false if the hourly limit is used up. One org at a time (advisory lock). */
export async function takeAiQuota(db: Db, orgId: string, kind: 'improve' | 'plan' | 'run' | 'explain', perHour: number, n = 1): Promise<boolean> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT pg_advisory_xact_lock(815400, hashtext($1))`, [orgId]);
    await c.query(`DELETE FROM ai_usage WHERE org_id = $1 AND at < now() - interval '1 day'`, [orgId]);
    const cnt = (await c.query(`SELECT count(*)::int n FROM ai_usage WHERE org_id = $1 AND kind = $2 AND at > now() - interval '1 hour'`, [orgId, kind])).rows[0].n;
    if (cnt + n > perHour) { await c.query('ROLLBACK'); return false; }
    await c.query(`INSERT INTO ai_usage (org_id, kind) SELECT $1, $2 FROM generate_series(1, $3)`, [orgId, kind, n]);
    await c.query('COMMIT'); return true;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

export async function aiRoutes(app: FastifyInstance, db: Db, ai: AiClient | undefined, orgAccess: OrgAccess) {
  app.get('/orgs/:orgId/ai', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    return ai ? { available: true, provider: ai.provider } : { available: false };
  });
  // Phase 9 step 3: instruction → reviewable plan (vetted in code).
  app.post('/orgs/:orgId/instructions/plan', { bodyLimit: 32 * 1024 }, async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    if (!ai) return reply.code(503).send({ error: 'ai_unavailable', message: 'AI is not set up on this server (AI_PROVIDER / AI_API_KEY).' });
    const b = (req.body ?? {}) as any;
    const text = typeof b.instructions === 'string' ? b.instructions.trim() : '';
    if (text.length < 3 || text.length > 4000) return reply.code(400).send({ error: 'bad_request', message: 'Write the instructions first (3–4000 characters).' });
    let url: string | undefined;
    if (b.projectId !== undefined) {
      if (typeof b.projectId !== 'string' || !UUID.test(b.projectId)) return reply.code(404).send({ error: 'not_found' });
      url = (await db.query(`SELECT config->>'url' AS url FROM projects WHERE id = $1 AND org_id = $2`, [b.projectId, a.orgId])).rows[0]?.url;
      if (!url) return reply.code(404).send({ error: 'not_found' });
    } else if (typeof b.url === 'string' && /^https?:\/\/\S{1,300}$/.test(b.url)) url = b.url;
    else return reply.code(400).send({ error: 'bad_request', message: 'Give the site URL first.' });
    if (!(await takeAiQuota(db, a.orgId, 'plan', PLAN_LIMITS.perOrgPerHour))) return reply.code(429).send({ error: 'rate_limited', message: `Plans can be made ${PLAN_LIMITS.perOrgPerHour} times per hour per organisation. Try again later.` });
    try { return await makePlan(ai, text, url!); }
    catch (e) {
      if (e instanceof PlanError) return reply.code(422).send({ error: 'bad_plan', message: e.message });
      if (e instanceof AiError) return reply.code(502).send({ error: 'ai_error', message: e.message });
      throw e;
    }
  });
  app.post('/orgs/:orgId/instructions/improve', { bodyLimit: 32 * 1024 }, async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    if (!ai) return reply.code(503).send({ error: 'ai_unavailable', message: 'AI is not set up on this server (AI_PROVIDER / AI_API_KEY).' });
    const b = (req.body ?? {}) as any;
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (text.length < IMPROVE_LIMITS.minChars || text.length > IMPROVE_LIMITS.maxChars) return reply.code(400).send({ error: 'bad_request', message: `Write between ${IMPROVE_LIMITS.minChars} and ${IMPROVE_LIMITS.maxChars} characters first.` });
    let url: string | undefined; let settings: Record<string, unknown> | undefined;
    if (b.projectId !== undefined) {
      if (typeof b.projectId !== 'string' || !UUID.test(b.projectId)) return reply.code(404).send({ error: 'not_found' });
      const p = (await db.query(`SELECT config FROM projects WHERE id = $1 AND org_id = $2`, [b.projectId, a.orgId])).rows[0];
      if (!p) return reply.code(404).send({ error: 'not_found' });   // never another org's project
      url = p.config?.url; settings = { maxPages: p.config?.maxPages, login: !!p.config?.auth, devices: p.config?.visual?.devices?.length ?? 0 };
    } else if (typeof b.url === 'string' && /^https?:\/\/[^\s]{1,300}$/.test(b.url)) url = b.url;
    if (!(await takeAiQuota(db, a.orgId, 'improve', IMPROVE_LIMITS.perOrgPerHour))) return reply.code(429).send({ error: 'rate_limited', message: `The magic pencil can be used ${IMPROVE_LIMITS.perOrgPerHour} times per hour per organisation. Try again later.` });
    try { return await improveInstructions(ai, { text, url, settings }); }
    catch (e) { if (e instanceof AiError) return reply.code(e.status === 400 ? 400 : 502).send({ error: 'ai_error', message: e.message }); throw e; }
  });
}

/** AI calls a run may make (plan at run start + element picks + AI checks), reserved up front from the org's hourly allowance. */
export const RUN_AI_LIMITS = { perOrgPerHour: Number(process.env.TP_RUN_AI_PER_HOUR ?? 1200) };

/** Reserves the most AI calls a run could make. denied = the org's hourly allowance can't cover it (the run goes without AI). */
export async function reserveRunAi<T>(db: Db, orgId: string, cfg: { plan?: unknown }, ai: T | undefined): Promise<{ ai?: T; reserved: number; denied: boolean } | undefined> {
  if (!ai) return undefined;
  const need = (cfg.plan ? 0 : 1) + JOURNEY_LIMITS.aiCalls;
  const ok = await takeAiQuota(db, orgId, 'run', RUN_AI_LIMITS.perOrgPerHour, need).catch(() => false);
  return ok ? { ai, reserved: need, denied: false } : { reserved: 0, denied: true };
}
/** Gives back the part of a reservation the run didn't use. Unknown usage (crash, no result) keeps the reservation. */
export async function refundRunAi(db: Db, orgId: string, reserved: number, used: number | undefined) {
  if (typeof used !== 'number' || !Number.isFinite(used)) return 0;
  const back = reserved - Math.min(reserved, Math.max(0, Math.floor(used)));
  if (back > 0) await db.query(`DELETE FROM ai_usage WHERE id IN (SELECT id FROM ai_usage WHERE org_id = $1 AND kind = 'run' ORDER BY at DESC, id DESC LIMIT $2)`, [orgId, back]);
  return back;
}
