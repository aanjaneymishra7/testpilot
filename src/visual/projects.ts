/**
 * Projects: saved test setups per org (SCOPE-3 step 1) + their routes (baseline images, diffs, accept/reject, project runs).
 * Owners create/change/delete projects; any member starts runs and reviews changes (recorded). Login secrets of a project
 * are encrypted (AES-GCM bound to the project id) and only decrypted to start a run.
 * A project run with a URL override (e.g. a PR preview) runs READ-ONLY unless that URL is on a verified domain.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import { stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { UUID, OrgError } from '../orgs/service.js';
import { resolveDevices, listDevices, DEVICE_LIMITS } from './devices.js';
import { checkRunSize, orgPlan, planSummary } from '../orgs/plans.js';
import { assertEngineAllowed, availableEngines } from '../engine/engines.js';
import { RunBody, ACTIVE, type Runs } from '../runs/service.js';
import type { Domains } from '../domains/service.js';
import type { SecretBox } from '../platform/secrets.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { KeyAccess } from '../keys/routes.js';
import { cleanMasks, cleanViewports } from './capture.js';
import { decide, baselinePath } from './compare.js';
import { storageFor } from '../storage/storage.js';

const MAX_PROJECTS = 50;

/** Keeps only {id, orientations} after validating against the allow-list (unknown device → 400). */
function enginesOf(v: unknown) {
  if (!Array.isArray(v) || v.length > 3 || !v.every(e => e === 'chromium' || e === 'firefox' || e === 'webkit')) throw new OrgError('bad_request', 400, 'config.visual.engines: chromium, firefox and/or webkit');
  for (const e of v) { try { assertEngineAllowed(e); } catch (err: any) { throw new OrgError('engine_unavailable', 400, err.message); } }
  return [...new Set(v as string[])];
}
function devicesOf(v: unknown) {
  try { resolveDevices(v); } catch (e: any) { throw new OrgError('bad_request', 400, `config.visual.devices: ${e.message}`); }
  return (v as any[]).map(d => ({ id: d.id, ...(d.orientations ? { orientations: d.orientations } : {}) }));
}

export class Projects {
  constructor(private db: Db, private runs: Runs, private domains: Domains, private box: SecretBox, private outRoot: string) {}

  private parse(body: any, isNew = false) {
    const name = body?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\u0000-\u001f​-‏‪-‮]/.test(name)) throw new OrgError('invalid_name', 400, 'Give the project a name (1-100 visible characters)');
    const { visual, a11y, ...rest } = body?.config ?? {};
    // Phase 7: accessibility checks ON for new projects unless a11y: false; existing projects keep what they have
    const run = { ...rest, ...(a11y === false ? {} : a11y !== undefined ? { a11y } : isNew ? { a11y: {} } : {}) };
    const p = RunBody.safeParse(run);
    if (!p.success) throw new OrgError('bad_request', 400, p.error.issues.map(i => `config.${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 500));
    const { password, totpSecret, ...auth } = p.data.auth ?? ({} as any);
    return { name: name.trim(), config: { ...p.data, auth: p.data.auth ? auth : undefined, visual: { viewports: cleanViewports(visual?.viewports), masks: cleanMasks(visual?.masks), ...(visual?.devices ? { devices: devicesOf(visual.devices) } : {}), ...(visual?.engines ? { engines: enginesOf(visual.engines) } : {}) } }, secrets: password || totpSecret ? { password, totpSecret } : null };
  }

  async create(orgId: string, body: unknown) {
    const v = this.parse(body, true); checkRunSize(await orgPlan(this.db, orgId), v.config.visual, v.config.maxPages);
    return withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM orgs WHERE id = $1 FOR UPDATE`, [orgId]);
      if ((await tx.query(`SELECT count(*)::int n FROM projects WHERE org_id = $1`, [orgId])).rows[0].n >= MAX_PROJECTS) throw new OrgError('too_many_projects', 429, `At most ${MAX_PROJECTS} projects`);
      const id = (await tx.query(`SELECT gen_random_uuid() id`)).rows[0].id as string;
      await tx.query(`INSERT INTO projects (id, org_id, name, config, secrets_enc) VALUES ($1,$2,$3,$4,$5)`, [id, orgId, v.name, v.config, v.secrets ? this.box.seal(id, v.secrets) : null]);
      return { id, name: v.name, config: v.config };
    });
  }
  async update(orgId: string, id: string, body: unknown) {
    if (!UUID.test(id)) return null; const v = this.parse(body); checkRunSize(await orgPlan(this.db, orgId), v.config.visual, v.config.maxPages);
    const r = await this.db.query(`UPDATE projects SET name = $3, config = $4, secrets_enc = CASE WHEN $5::bytea IS NULL THEN secrets_enc ELSE $5 END WHERE id = $1 AND org_id = $2`,
      [id, orgId, v.name, v.config, v.secrets ? this.box.seal(id, v.secrets) : null]);
    return r.rowCount ? { id, name: v.name, config: v.config } : null;
  }
  async list(orgId: string) { return (await this.db.query(`SELECT id, name, config, created_at FROM projects WHERE org_id = $1 ORDER BY created_at DESC`, [orgId])).rows; }
  async get(orgId: string, id: string) {
    if (!UUID.test(id)) return null;
    const p = (await this.db.query(`SELECT id, name, config, created_at FROM projects WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0];
    if (!p) return null;
    const baseline = (await this.db.query(`SELECT key, kind, file, accepted_at, (SELECT email FROM users WHERE id = accepted_by) AS accepted_by FROM baseline_items WHERE project_id = $1 AND org_id = $2 ORDER BY key`, [id, orgId])).rows;
    const runs = (await this.db.query(`SELECT id, status, verdict, target_url, created_at FROM runs WHERE project_id = $1 AND org_id = $2 ORDER BY created_at DESC LIMIT 20`, [id, orgId])).rows;
    return { ...p, baseline, runs };
  }
  async delete(orgId: string, id: string) {
    if (!UUID.test(id) || !((await this.db.query(`DELETE FROM projects WHERE id = $1 AND org_id = $2`, [id, orgId])).rowCount)) return false;
    await storageFor(this.outRoot).remove(`baselines/${id}`);   // baseline images go too
    return true;
  }

  /** Starts a run of the project. url override (PR preview): active features dropped unless that URL is verified. */
  async run(orgId: string, id: string, actor: { userId?: string; keyId?: string }, override: { url?: unknown; untrusted?: boolean } = {}) {
    if (!UUID.test(id)) return null;
    const p = (await this.db.query(`SELECT config, secrets_enc FROM projects WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0];
    if (!p) return null;
    const secrets = p.secrets_enc ? this.box.open(id, p.secrets_enc) : {};
    const body: any = { ...p.config, auth: p.config.auth ? { ...p.config.auth, ...secrets } : undefined };
    const skipped: string[] = [];
    if (override.url !== undefined) {
      if (typeof override.url !== 'string' || override.url.length > 2000) throw new OrgError('bad_request', 400, 'url must be a URL');
      body.url = override.url;
    }
    // untrusted (fork PR): read-only and no login, whatever the domain. Unverified preview URL: the same.
    if (override.untrusted || (override.url !== undefined && !(await this.domains.approvedForActive(orgId, String(body.url))))) {
      {
        for (const f of ACTIVE) if (body[f]) { body[f] = false; skipped.push(f); }
        // An unverified preview (e.g. built from a fork) may be attacker-controlled: never send it our login credentials.
        if (body.auth) { body.auth = undefined; body.otpSecurity = false; skipped.push('login'); }
      }
    }
    if (skipped.length || override.untrusted) body.untrusted = true;   // recorded: such runs never seed or update the baseline
    const r = await this.runs.create(orgId, actor, body, { projectId: id });
    return skipped.length ? { ...r, skipped: [...new Set([...(r as any).skipped ?? [], ...skipped])], skippedReason: 'preview URL is not on a verified domain: read-only run' } : r;
  }
}

export async function projectRoutes(app: FastifyInstance, db: Db, projects: Projects, outRoot: string, orgAccess: OrgAccess, keyAccess: KeyAccess) {
  const fail = (reply: FastifyReply, e: unknown) => { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; };
  const pid = (req: FastifyRequest) => String((req.params as any).projectId ?? '');
  app.post('/orgs/:orgId/projects', async (req, reply) => { const a = await orgAccess(req, reply, 'owner'); if (!a) return; try { return reply.code(201).send(await projects.create(a.orgId, req.body)); } catch (e) { return fail(reply, e); } });
  app.get('/orgs/:orgId/projects', async (req, reply) => { const a = await orgAccess(req, reply); if (!a) return; return projects.list(a.orgId); });
  app.get('/orgs/:orgId/projects/:projectId', async (req, reply) => { const a = await orgAccess(req, reply); if (!a) return; return (await projects.get(a.orgId, pid(req))) ?? reply.code(404).send({ error: 'not_found' }); });
  app.patch('/orgs/:orgId/projects/:projectId', async (req, reply) => { const a = await orgAccess(req, reply, 'owner'); if (!a) return; try { return (await projects.update(a.orgId, pid(req), req.body)) ?? reply.code(404).send({ error: 'not_found' }); } catch (e) { return fail(reply, e); } });
  app.delete('/orgs/:orgId/projects/:projectId', async (req, reply) => { const a = await orgAccess(req, reply, 'owner'); if (!a) return; return (await projects.delete(a.orgId, pid(req))) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' }); });
  const start = async (orgId: string, actor: any, req: FastifyRequest, reply: FastifyReply) => {
    try { const r = await projects.run(orgId, pid(req), actor, { url: (req.body as any)?.url }); return r ? reply.code(202).send(r) : reply.code(404).send({ error: 'not_found' }); } catch (e) { return fail(reply, e); }
  };
  app.post('/orgs/:orgId/projects/:projectId/runs', async (req, reply) => { const a = await orgAccess(req, reply); if (!a) return; return start(a.orgId, { userId: a.userId }, req, reply); });
  // Phase 8 (part): plan, limits and this month's usage for any member; plan history for owners only.
  app.get('/orgs/:orgId/plan', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const owner = (await db.query(`SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2`, [a.orgId, a.userId])).rows[0]?.role === 'owner';
    return planSummary(db, a.orgId, owner);
  });
  // Phase 7: accessibility trend (last 30 project runs with an a11y result)
  app.get('/orgs/:orgId/projects/:projectId/a11y', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const pid = String((req.params as any).projectId); if (!UUID.test(pid)) return reply.code(404).send({ error: 'not_found' });
    if (!(await db.query(`SELECT 1 FROM projects WHERE id = $1 AND org_id = $2`, [pid, a.orgId])).rows[0]) return reply.code(404).send({ error: 'not_found' });
    const rows = (await db.query(`SELECT r.id, r.created_at, d.status, (d.details->>'count')::int AS count, jsonb_array_length(coalesce(d.details->'newIssues', '[]'::jsonb)) AS new, jsonb_array_length(coalesce(d.details->'fixedIssues', '[]'::jsonb)) AS fixed
      FROM run_diffs d JOIN runs r ON r.id = d.run_id AND r.org_id = d.org_id WHERE r.project_id = $1 AND r.org_id = $2 AND d.key = 'a11y' ORDER BY r.created_at DESC, r.id LIMIT 30`, [pid, a.orgId])).rows;
    return { runs: rows };
  });
  // Device profiles (Phase 4): for API users and the dashboard's device picker.
  app.get('/v1/devices', async (req, reply) => { const k = await keyAccess(req, reply); if (!k) return; return { devices: listDevices(), limits: DEVICE_LIMITS, engines: availableEngines() }; });
  app.get('/orgs/:orgId/devices', async (req, reply) => { const a = await orgAccess(req, reply); if (!a) return; return { devices: listDevices(), limits: DEVICE_LIMITS, plan: await orgPlan(db, a.orgId), engines: availableEngines() }; });
  app.post('/v1/projects/:projectId/runs', async (req, reply) => { const k = await keyAccess(req, reply); if (!k) return; return start(k.orgId, { keyId: k.keyId }, req, reply); });

  app.get('/orgs/:orgId/projects/:projectId/baseline/:file', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const file = String((req.params as any).file);
    const owned = (await db.query(`SELECT 1 FROM baseline_items WHERE project_id = $1 AND org_id = $2 AND file = $3`, [UUID.test(pid(req)) ? pid(req) : null, a.orgId, file])).rows[0];
    const f = owned && baselinePath(outRoot, pid(req), file) ? await storageFor(outRoot).open(`baselines/${pid(req)}/${file}`) : null;
    if (!f) return reply.code(404).send({ error: 'not_found' });
    f.stream.on('close', () => { void f.close(); });
    return reply.header('content-type', 'image/png').header('content-security-policy', "default-src 'none'; sandbox").send(f.stream);
  });
  app.get('/orgs/:orgId/runs/:runId/diffs', async (req, reply) => {
    const a = await orgAccess(req, reply); if (!a) return;
    const id = String((req.params as any).runId);
    if (!UUID.test(id) || !(await db.query(`SELECT 1 FROM runs WHERE id = $1 AND org_id = $2`, [id, a.orgId])).rows[0]) return reply.code(404).send({ error: 'not_found' });   // another org's run: same as not existing
    return (await db.query(`SELECT d.key, d.kind, d.status, d.ratio, d.diff_file, d.details - 'snapshot' AS details, d.decision, d.decided_at, (SELECT email FROM users WHERE id = d.decided_by) AS decided_by
      FROM run_diffs d WHERE d.run_id = $1 AND d.org_id = $2 ORDER BY d.kind, d.key`, [id, a.orgId])).rows;
  });
  for (const [path, decision] of [['accept', 'accepted'], ['reject', 'rejected']] as const)
    app.post(`/orgs/:orgId/runs/:runId/diffs/${path}`, async (req, reply) => {
      const a = await orgAccess(req, reply); if (!a) return;
      const r = await decide(db, outRoot, a.orgId, String((req.params as any).runId), (req.body as any)?.key, a.userId, decision);
      return r === 'ok' ? { status: decision } : reply.code(r === 'not_found' ? 404 : 409).send({ error: r, ...(r === 'untrusted_run' ? { message: 'This run came from a fork or an unverified preview: its screenshots can\'t become the baseline. Accept the change from a trusted run.' } : {}) });
    });
}
