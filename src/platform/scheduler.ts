/**
 * Background housekeeping. Several scheduler instances may run (one per server): each job takes a Postgres advisory
 * lock first, so per cycle it runs on ONE instance only (Phase 1); the others skip that cycle.
 *  - reaper: runs whose worker stopped -> error                         (every 30 s)
 *  - retention: finished runs older than TP_RETENTION_HOURS -> deleted (rows + files); run folders with no run row
 *    (org deleted, crashed before cleanup) -> deleted                   (hourly)
 *  - domains: daily re-verification                                     (hourly batch)
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../db/db.js';
import { reapStaleRuns } from '../runs/worker.js';
import type { Domains } from '../domains/service.js';
import { UUID } from '../orgs/service.js';
import { storageFor } from '../storage/storage.js';

/** Runs fn only if no other scheduler holds this job's lock right now (session advisory lock, held while fn runs). */
export async function runExclusive<T>(db: Db, name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  const c = await db.connect(); let broken = false;
  try {
    const got = (await c.query(`SELECT pg_try_advisory_lock(815600, hashtext($1)) AS ok`, [name])).rows[0].ok;
    if (!got) return { ran: false };
    try { return { ran: true, value: await fn() }; }
    finally {   // round 28: if the unlock fails, destroy the connection so Postgres drops the lock (never pooled while holding it)
      const ok = await c.query(`SELECT pg_advisory_unlock(815600, hashtext($1)) AS ok`, [name]).then(r => r.rows[0]?.ok === true, () => false);
      if (!ok) broken = true;
    }
  } finally { c.release(broken); }
}

export async function retentionSweep(db: Db, outRoot: string, retentionMs: number, now = new Date()) {
  const cutoff = new Date(now.getTime() - retentionMs);
  const old = (await db.query(`DELETE FROM runs WHERE finished_at < $1 RETURNING id`, [cutoff])).rows.map(r => r.id as string);
  for (const id of old) await storageFor(outRoot).remove(id);
  let orphans = 0;
  let names: string[] = [];
  try { names = await readdir(outRoot); } catch { return { deleted: old.length, orphans }; }
  const runIds = names.filter(n => UUID.test(n));
  if (runIds.length) {
    const known = new Set((await db.query(`SELECT id FROM runs WHERE id = ANY($1::uuid[])`, [runIds])).rows.map(r => r.id));
    for (const n of runIds) {
      if (known.has(n)) continue;
      const st = await stat(join(outRoot, n)).catch(() => null);
      if (st && now.getTime() - st.mtimeMs > 10 * 60_000) { await rm(join(outRoot, n), { recursive: true, force: true }).catch(() => {}); orphans++; } // grace: a run being created right now
    }
  }
  return { deleted: old.length, orphans };
}

export class Scheduler {
  private timers: NodeJS.Timeout[] = [];
  constructor(private db: Db, private o: { outRoot: string; retentionMs: number; domains?: Domains; now?: () => Date; extra?: Array<[string, number, () => Promise<unknown>]> }) {}
  private every(ms: number, name: string, fn: () => Promise<unknown>) {
    const run = () => runExclusive(this.db, name, fn).catch(e => console.error(`[testpilot] scheduled job ${name} failed:`, e?.message ?? e));
    void run(); const t = setInterval(run, ms); t.unref(); this.timers.push(t);
  }
  start() {
    this.every(30_000, 'reaper', () => reapStaleRuns(this.db, { now: this.o.now }));
    this.every(3_600_000, 'retention', () => retentionSweep(this.db, this.o.outRoot, this.o.retentionMs, this.o.now?.()));
    if (this.o.domains) this.every(3_600_000, 'domains', () => this.o.domains!.recheckDue());
    if (this.o.extra) for (const [name, ms, fn] of this.o.extra) this.every(ms, name, fn);
    return this;
  }
  stop() { this.timers.forEach(clearInterval); this.timers = []; }
}
