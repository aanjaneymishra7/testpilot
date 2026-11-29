/**
 * Phase 1 step 7: bounded local load test of the run queue (no browsers, no network).
 *   npm run loadtest            (WORKERS=4 ORGS=10 RUNS=200 PER_ORG=2 by default; needs the dev Postgres)
 * Checks: every run executes exactly once, no org ever has more than PER_ORG running, the queue drains.
 * Prints wait (queued → started) p50/p95 and throughput. These numbers are for THIS machine; set real targets per deployment.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import type { Db } from '../src/db/db.js';
import { Worker, type Executor } from '../src/runs/worker.js';
import { SecretBox } from '../src/platform/secrets.js';

export async function runLoad(db: Db, o: { workers: number; orgs: number; runs: number; perOrg: number; minMs?: number; maxMs?: number }) {
  const orgIds: string[] = [];
  for (let i = 0; i < o.orgs; i++) orgIds.push((await db.query(`INSERT INTO orgs (name) VALUES ($1) RETURNING id`, ['load-' + i])).rows[0].id);
  for (let i = 0; i < o.runs; i++) await db.query(`INSERT INTO runs (id, org_id, target_url, config, created_at) VALUES ($1, $2, 'https://load.test/', '{"url":"https://load.test/","maxPages":1}', now())`, [randomUUID(), orgIds[i % o.orgs]]);
  const executed = new Map<string, number>(); const running = new Map<string, number>(); let maxPerOrg = 0; const orgOf = new Map<string, string>();
  for (const r of (await db.query(`SELECT id, org_id FROM runs WHERE org_id = ANY($1)`, [orgIds])).rows) orgOf.set(r.id, r.org_id);
  const ex: Executor = async (_cfg, run) => {
    const org = orgOf.get(run.id)!; executed.set(run.id, (executed.get(run.id) ?? 0) + 1);
    running.set(org, (running.get(org) ?? 0) + 1); maxPerOrg = Math.max(maxPerOrg, running.get(org)!);
    await new Promise(r => setTimeout(r, (o.minMs ?? 20) + Math.random() * ((o.maxMs ?? 80) - (o.minMs ?? 20))));
    running.set(org, running.get(org)! - 1);
    return { ...run, status: 'passed', findings: [], pagesVisited: [], requests: [], steps: [] } as any;
  };
  const out = mkdtempSync(join(tmpdir(), 'tp-load-')); const box = new SecretBox('07'.repeat(32));
  const ws = Array.from({ length: o.workers }, () => new Worker(db, box, { executor: ex, outRoot: out, heartbeatMs: 1000, perOrgRunning: o.perOrg }));
  const t0 = Date.now(); ws.forEach(w => void w.loop(20));
  for (;;) { const n = (await db.query(`SELECT count(*)::int n FROM runs WHERE org_id = ANY($1) AND status IN ('queued', 'running')`, [orgIds])).rows[0].n; if (!n) break; if (Date.now() - t0 > 600_000) throw new Error('queue did not drain in 10 minutes'); await new Promise(r => setTimeout(r, 100)); }
  const secs = (Date.now() - t0) / 1000; await Promise.all(ws.map(w => w.stop(5000)));
  const waits = (await db.query(`SELECT extract(epoch FROM started_at - created_at) * 1000 AS ms FROM runs WHERE org_id = ANY($1) ORDER BY 1`, [orgIds])).rows.map(r => Number(r.ms));
  const pct = (p: number) => Math.round(waits[Math.min(waits.length - 1, Math.floor(p * waits.length))]);
  const statuses = (await db.query(`SELECT status, count(*)::int n FROM runs WHERE org_id = ANY($1) GROUP BY 1`, [orgIds])).rows;
  return { runs: o.runs, executedOnce: [...executed.values()].every(n => n === 1) && executed.size === o.runs, duplicates: [...executed.values()].filter(n => n > 1).length,
    maxRunningPerOrg: maxPerOrg, perOrgLimit: o.perOrg, statuses: Object.fromEntries(statuses.map(r => [r.status, r.n])), seconds: Math.round(secs * 10) / 10,
    runsPerSec: Math.round(o.runs / secs * 10) / 10, waitMsP50: pct(0.5), waitMsP95: pct(0.95) };
}

if (process.argv[1]?.endsWith('loadtest.ts')) {
  const { createDb } = await import('../src/db/db.js'); const { migrate } = await import('../src/db/migrate.js');
  const db = createDb(process.env.DATABASE_URL); await migrate(db);
  const n = (k: string, d: number) => Number(process.env[k] ?? d);
  const r = await runLoad(db, { workers: n('WORKERS', 4), orgs: n('ORGS', 10), runs: n('RUNS', 200), perOrg: n('PER_ORG', 2) });
  console.log(JSON.stringify(r, null, 2));
  await db.query(`DELETE FROM orgs WHERE name LIKE 'load-%'`); await db.end();
  process.exit(r.executedOnce && r.maxRunningPerOrg <= r.perOrgLimit ? 0 : 1);
}
