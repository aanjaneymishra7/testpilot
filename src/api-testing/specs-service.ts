/**
 * API specs stored per org (OpenAPI 3 / Swagger 2 / Postman). Parsed on upload with all the hostile-input limits of
 * spec.ts; the original text is kept (<= 5 MB) so runs re-import it inside the worker. Every query is scoped by org.
 */
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { SpecError } from './spec.js';
import { importSpecOffThread, SpecBusyError } from './spec-thread.js';
import { UUID, OrgError } from '../orgs/service.js';
import type { OrgAccess } from '../orgs/routes.js';
import type { KeyAccess } from '../keys/routes.js';

const MAX_SPECS_PER_ORG = 50;

export class ApiSpecs {
  constructor(private db: Db) {}

  async create(orgId: string, userId: string | null, name: unknown, text: unknown) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/.test(name)) throw new OrgError('invalid_name', 400, 'Give the spec a name (1-100 visible characters)');
    if (typeof text !== 'string') throw new OrgError('invalid_spec', 400, 'Send the spec as text (JSON or YAML)');
    let model;
    try { model = await importSpecOffThread(text, 10_000, orgId); } catch (e) { if (e instanceof SpecError) throw new OrgError('invalid_spec', 400, e.message); if (e instanceof SpecBusyError) throw new OrgError('busy', 503, e.message); throw e; }
    if (model.format === 'traffic') throw new OrgError('invalid_spec', 400, 'Unsupported spec format');
    return withTx(this.db, async tx => {
      await tx.query(`SELECT id FROM orgs WHERE id = $1 FOR UPDATE`, [orgId]);
      if ((await tx.query(`SELECT count(*)::int n FROM api_specs WHERE org_id = $1`, [orgId])).rows[0].n >= MAX_SPECS_PER_ORG) throw new OrgError('too_many_specs', 429, `At most ${MAX_SPECS_PER_ORG} specs per organisation. Delete old ones first.`);
      const endpoints = model.endpoints.map(e => ({ id: e.id, method: e.method, path: e.path, summary: e.summary ?? null, requiresAuth: e.requiresAuth, params: e.params.map(p => `${p.in}:${p.name}`) }));
      const r = (await tx.query(`INSERT INTO api_specs (org_id, name, format, title, endpoint_count, warnings, spec_text, created_by, endpoints, server_hints) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, created_at`,
        [orgId, name.trim(), model.format, model.title, model.endpoints.length, JSON.stringify(model.warnings.slice(0, 50)), text, userId, JSON.stringify(endpoints), JSON.stringify(model.serverHints)])).rows[0];
      return { id: r.id as string, name: name.trim(), format: model.format, title: model.title, endpointCount: model.endpoints.length, warnings: model.warnings.slice(0, 50), serverHints: model.serverHints };
    });
  }

  async list(orgId: string) {
    return (await this.db.query(`SELECT id, name, format, title, endpoint_count, warnings, created_at FROM api_specs WHERE org_id = $1 ORDER BY created_at DESC`, [orgId])).rows;
  }

  /** Spec summary with its endpoint list (no schemas: those stay server-side). */
  async get(orgId: string, id: string) {
    if (!UUID.test(id)) return null;
    // saved at upload: viewing never re-parses (round 14)
    const r = (await this.db.query(`SELECT id, name, format, title, endpoint_count, warnings, created_at, endpoints, server_hints FROM api_specs WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0];
    if (!r) return null;
    const { server_hints, ...rest } = r;
    return { ...rest, serverHints: server_hints };
  }

  async text(orgId: string, id: string): Promise<string | null> {
    if (!UUID.test(id)) return null;
    return (await this.db.query(`SELECT spec_text FROM api_specs WHERE id = $1 AND org_id = $2`, [id, orgId])).rows[0]?.spec_text ?? null;
  }

  async delete(orgId: string, id: string) {
    if (!UUID.test(id)) return false;
    return ((await this.db.query(`DELETE FROM api_specs WHERE id = $1 AND org_id = $2`, [id, orgId])).rowCount ?? 0) > 0;
  }
}

export async function apiSpecRoutes(app: FastifyInstance, specs: ApiSpecs, orgAccess: OrgAccess, keyAccess: KeyAccess) {
  const fail = (reply: any, e: unknown) => { if (e instanceof OrgError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; };
  type Who = { orgId: string; userId: string | null };
  const viaSession = async (req: any, reply: any): Promise<Who | undefined> => { const a = await orgAccess(req, reply); return a && { orgId: a.orgId, userId: a.userId }; };
  const viaKey = async (req: any, reply: any): Promise<Who | undefined> => { const k = await keyAccess(req, reply); return k && { orgId: k.orgId, userId: null }; };
  for (const [base, who] of [['/orgs/:orgId/api-specs', viaSession], ['/v1/api-specs', viaKey]] as const) {
    // Specs can be large: this route alone accepts up to 6 MB (the spec itself is capped at 5 MB when parsed).
    app.post(base, { bodyLimit: 6 * 1024 * 1024 }, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      const b = (req.body ?? {}) as any;
      try { return reply.code(201).send(await specs.create(w.orgId, w.userId, b.name, b.spec)); } catch (e) { return fail(reply, e); }
    });
    app.get(base, async (req, reply) => { const w = await who(req, reply); if (!w) return; return specs.list(w.orgId); });
    app.get(`${base}/:specId`, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      return (await specs.get(w.orgId, String((req.params as any).specId))) ?? reply.code(404).send({ error: 'not_found' });
    });
    app.delete(`${base}/:specId`, async (req, reply) => {
      const w = await who(req, reply); if (!w) return;
      return (await specs.delete(w.orgId, String((req.params as any).specId))) ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
    });
  }
}
