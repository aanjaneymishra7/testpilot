/**
 * Phase 1: health and metrics. No credentials, emails, URLs or run content: only counts, ages and timings.
 *  - /healthz: the process is up.        - /readyz: the database answers within 2 s.
 *  - /internal/metrics: JSON, only with `Authorization: Bearer <TP_METRICS_TOKEN>` (404 when no token is configured).
 */
import { timingSafeEqual, createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';

const counters = new Map<string, number>();
/** In-process counters for failures that are otherwise only logged (report/storage writes, mute rules...). */
export function incr(name: string, by = 1) { counters.set(name, (counters.get(name) ?? 0) + by); }

export async function collectMetrics(db: Db, extra: () => Record<string, number> = () => ({})) {
  const t0 = performance.now();
  await db.query('SELECT 1');
  const dbMs = Math.round((performance.now() - t0) * 10) / 10;
  // round 28: three small queries, each on an index (active runs / finished_at / started_at), never a full table scan
  const [act, fin, wait] = await Promise.all([
    db.query(`SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued, count(*) FILTER (WHERE status = 'running')::int AS running,
        coalesce(extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'queued')), 0)::int AS oldest_queued_sec,
        count(DISTINCT worker_id) FILTER (WHERE status = 'running' AND heartbeat_at > now() - interval '60 seconds')::int AS workers_busy
      FROM runs WHERE status IN ('queued', 'running')`),
    db.query(`SELECT count(*) FILTER (WHERE status = 'passed')::int AS passed_1h, count(*) FILTER (WHERE status = 'failed')::int AS failed_1h,
        count(*) FILTER (WHERE status = 'error')::int AS error_1h, count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_1h
      FROM runs WHERE finished_at IS NOT NULL AND finished_at > now() - interval '1 hour'`),
    db.query(`SELECT coalesce(percentile_disc(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM started_at - created_at)), 0)::int AS wait_p95_sec
      FROM runs WHERE started_at IS NOT NULL AND started_at > now() - interval '1 hour'`),
  ]);
  const q = { ...act.rows[0], ...fin.rows[0], ...wait.rows[0] };
  return { at: new Date().toISOString(), queue: { queued: q.queued, running: q.running, oldestQueuedSec: q.oldest_queued_sec, waitP95Sec1h: q.wait_p95_sec },
    runs1h: { passed: q.passed_1h, failed: q.failed_1h, error: q.error_1h, cancelled: q.cancelled_1h }, workersBusy: q.workers_busy,
    db: { latencyMs: dbMs, poolTotal: db.totalCount, poolIdle: db.idleCount, poolWaiting: db.waitingCount },
    counters: Object.fromEntries(counters), ...extra(), process: { uptimeSec: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576) } };
}

const same = (a: string, b: string) => { const x = createHash('sha256').update(a).digest(), y = createHash('sha256').update(b).digest(); return timingSafeEqual(x, y); };

export async function healthRoutes(app: FastifyInstance, db: Db, o: { token?: string; extra?: () => Record<string, number> }) {
  app.get('/healthz', async (_req, reply) => reply.header('cache-control', 'no-store').send({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    try { await Promise.race([db.query('SELECT 1'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000).unref())]); return reply.header('cache-control', 'no-store').send({ ok: true }); }
    catch { return reply.code(503).header('cache-control', 'no-store').send({ ok: false, error: 'database_unavailable' }); }
  });
  app.get('/internal/metrics', async (req, reply) => {
    const token = o.token; if (!token || token.length < 16) return reply.code(404).send({ error: 'not_found' });
    const got = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
    if (!same(got, token)) return reply.code(401).send({ error: 'unauthorised' });
    try { return reply.header('cache-control', 'no-store').send(await collectMetrics(db, o.extra)); }
    catch { return reply.code(503).send({ error: 'metrics_unavailable' }); }
  });
}
