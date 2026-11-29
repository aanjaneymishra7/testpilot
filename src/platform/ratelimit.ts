/**
 * Atomic rate limiting shared by every server (round 7 fix).
 * take() reserves a slot BEFORE the caller does any work: count + insert happen under a per-(kind,key) advisory lock in
 * one transaction, so N simultaneous requests can never all see the old count. Returns the event id (to release it, e.g.
 * after a successful login) or null when the limit is reached.
 */
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';

export async function take(db: Db, kind: string, key: string, max: number, windowMs: number, now = new Date()): Promise<string | null> {
  const k = key.slice(0, 300);
  return withTx(db, async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 815))`, [kind, k]);
    const n = (await tx.query(`SELECT count(*)::int n FROM rate_events WHERE kind = $1 AND key = $2 AND at > $3`, [kind, k, new Date(now.getTime() - windowMs)])).rows[0].n;
    if (n >= max) return null;
    const id = (await tx.query(`INSERT INTO rate_events (kind, key, at) VALUES ($1, $2, $3) RETURNING id`, [kind, k, now])).rows[0].id;
    if (Math.random() < 0.01) await tx.query(`DELETE FROM rate_events WHERE at < $1`, [new Date(now.getTime() - 86_400_000)]);
    return String(id);
  });
}

/** Gives a reserved slot back (e.g. the attempt turned out to be a successful login). */
export async function release(db: Db, id: string | null | undefined) {
  if (id) await db.query(`DELETE FROM rate_events WHERE id = $1`, [id]);
}
