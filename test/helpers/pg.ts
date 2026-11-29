/** Throwaway Postgres databases for tests (real Postgres, one database per test). */
import { after } from 'node:test';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db } from '../../src/db/db.js';
import { migrate } from '../../src/db/migrate.js';

export const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://tp@localhost/postgres?host=/tmp/pgsock&port=5433';
const created: string[] = [];
const pools: Db[] = [];
export async function admin<T>(fn: (c: pg.Client) => Promise<T>) { const c = new pg.Client(ADMIN_URL); await c.connect(); try { return await fn(c); } finally { await c.end(); } }
let ok = true;
try { await admin(c => c.query('select 1')); } catch { ok = false; }
export const pgAvailable = ok;
// No Postgres = FAIL, not a silent skip ("0 passed, 0 failed" looks like success). Opt out explicitly with TP_SKIP_PG_TESTS=1.
if (!ok && process.env.TP_SKIP_PG_TESTS !== '1') throw new Error(`Postgres not reachable at ${ADMIN_URL}. Start it, or set TP_SKIP_PG_TESTS=1 to skip database tests.`);
export const needsPg = { skip: !ok && `TP_SKIP_PG_TESTS=1: no Postgres at ${ADMIN_URL}` };

export async function freshDb(opts: { migrate?: boolean; statementTimeoutMs?: number } = {}): Promise<Db> {
  const name = 'tp_test_' + randomBytes(6).toString('hex');
  await admin(c => c.query(`CREATE DATABASE ${name}`));
  created.push(name);
  const db = createDb(ADMIN_URL.replace('/postgres?', `/${name}?`), { statementTimeoutMs: opts.statementTimeoutMs });
  pools.push(db);
  if (opts.migrate !== false) await migrate(db);
  return db;
}
export function trackPool(p: Db) { pools.push(p); }
after(async () => {
  await Promise.all(pools.map(p => p.end().catch(() => {})));
  if (ok) await admin(async c => { for (const n of created) await c.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`); });
});
