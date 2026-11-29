/** Phase 4 step 5: plan limits for device testing, and the per-run size check (rejected BEFORE a run starts). */
import { resolveDevices } from '../visual/devices.js';
import { cleanViewports, engineSupportsDevices, LIMITS } from '../visual/capture.js';
import { OrgError } from './service.js';

export type Plan = 'free' | 'pro' | 'team';
export const PLANS: Record<Plan, { deviceTargets: number; engines: boolean }> = { free: { deviceTargets: 2, engines: false }, pro: { deviceTargets: 6, engines: true }, team: { deviceTargets: 12, engines: true } };

/** Screenshots a run can take = (desktop viewports + device/orientation targets) × pages. Must fit the hard per-run cap. */
export function checkRunSize(plan: Plan, visual: { viewports?: unknown; devices?: unknown } | undefined, maxPages: number) {
  if (!visual) return { shots: 0, targets: 0, engines: 1 };
  let targets;
  try { targets = resolveDevices(visual.devices).length; } catch (e: any) { throw new OrgError('bad_request', 400, `visual.devices: ${e.message}`); }
  const lim = PLANS[plan] ?? PLANS.free;
  if (targets > lim.deviceTargets) throw new OrgError('plan_limit', 403, `Your ${plan} plan allows ${lim.deviceTargets} device/orientation combinations per run; this asks for ${targets}.`);
  // Phase 5: every extra engine repeats the crawl. Chromium always runs; Firefox has no device emulation.
  const engines = ['chromium', ...new Set(((visual as any).engines ?? []).filter((e: unknown) => e === 'firefox' || e === 'webkit') as string[])];
  const extra = engines.filter(e => e !== 'chromium');
  if (extra.length && !lim.engines) throw new OrgError('plan_limit', 403, `Firefox and WebKit testing needs the pro or team plan (you're on ${plan}).`);
  const vps = cleanViewports(visual.viewports).length;
  const shots = engines.reduce((n, e) => n + (vps + (engineSupportsDevices(e) ? targets : 0)) * maxPages, 0);
  if (shots > LIMITS.maxShots) throw new OrgError('run_too_big', 400, `This run would take up to ${shots} screenshots ((viewports + devices) × ${maxPages} pages × ${engines.length} engine(s)); the limit is ${LIMITS.maxShots}. Use fewer pages, devices or engines.`);
  return { shots, targets, engines: engines.length };
}

export async function orgPlan(db: { query: (q: string, p: unknown[]) => Promise<{ rows: any[] }> }, orgId: string): Promise<Plan> {
  return ((await db.query(`SELECT plan FROM orgs WHERE id = $1`, [orgId])).rows[0]?.plan ?? 'free') as Plan;
}

/** Phase 8 (part): what the Plan page shows. Usage is this calendar month (UTC), counted from runs; not enforced yet. */
export async function planSummary(db: { query: (q: string, p: unknown[]) => Promise<{ rows: any[] }> }, orgId: string, includeHistory: boolean) {
  const plan = await orgPlan(db, orgId);
  const u = (await db.query(`SELECT count(*)::int AS runs,
      coalesce(sum(jsonb_array_length(coalesce(summary->'visualShots', '[]'::jsonb))), 0)::int AS screenshots
    FROM runs WHERE org_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'`, [orgId])).rows[0];
  const history = includeHistory ? (await db.query(`SELECT from_plan, to_plan, reason, at FROM plan_changes WHERE org_id = $1 ORDER BY at DESC, id DESC LIMIT 20`, [orgId])).rows : undefined;
  return { plan, plans: Object.entries(PLANS).map(([name, l]) => ({ name, deviceTargets: l.deviceTargets, engines: l.engines, maxShotsPerRun: LIMITS.maxShots })),
    usage: { month: new Date().toISOString().slice(0, 7), runs: u.runs, screenshots: u.screenshots }, ...(history ? { history } : {}) };
}

/** Operator-only: change an org's plan and record who/why in the same transaction. */
export async function setPlanManually(db: { connect: () => Promise<any> }, orgId: string, to: string, operator: string, reason: string) {
  if (!Object.hasOwn(PLANS, to)) throw new Error(`plan must be one of: ${Object.keys(PLANS).join(', ')}`);
  if (!/^[A-Za-z0-9][\w.@+-]{1,59}$/.test(operator)) throw new Error('--by <operator name or email> is required (2-60 characters)');
  const why = reason.trim(); if (why.length < 5 || why.length > 500) throw new Error('--reason is required (5-500 characters)');
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const cur = (await c.query(`SELECT plan FROM orgs WHERE id = $1 FOR UPDATE`, [orgId])).rows[0];
    if (!cur) throw new Error('org not found');
    if (cur.plan === to) { await c.query('ROLLBACK'); return { changed: false, from: cur.plan, to }; }
    await c.query(`UPDATE orgs SET plan = $2 WHERE id = $1`, [orgId, to]);
    await c.query(`INSERT INTO plan_changes (org_id, from_plan, to_plan, by_operator, reason) VALUES ($1,$2,$3,$4,$5)`, [orgId, cur.plan, to, operator, why]);
    await c.query('COMMIT');
    return { changed: true, from: cur.plan, to };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
