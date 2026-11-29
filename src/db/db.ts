/**
 * Database access. Rules:
 *  - Only parameterised queries ($1, $2...): never build SQL from strings that carry user data.
 *  - Every statement has a timeout, so one slow query can't hold a connection forever.
 *  - Org-owned data is ALWAYS read/written with the org id in the WHERE clause (enforced by the schema's composite keys too).
 */
import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

/** Phase 1: pool size and statement timeout from the environment (validated), unless given explicitly. */
export function poolSettings(env: Record<string, string | undefined> = process.env) {
  const int = (k: string, def: number, min: number, max: number) => { const v = env[k]; if (v === undefined || v === '') return def; const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${k} must be a whole number from ${min} to ${max}`); return n; };
  return { max: int('TP_DB_POOL_MAX', 10, 1, 200), statementTimeoutMs: int('TP_DB_STATEMENT_TIMEOUT_MS', 15_000, 1000, 600_000) };
}

export function createDb(url = process.env.DATABASE_URL, opts: { max?: number; statementTimeoutMs?: number } = {}): Db {
  if (!url) throw new Error('DATABASE_URL is not set');
  const env = poolSettings(); opts = { max: opts.max ?? env.max, statementTimeoutMs: opts.statementTimeoutMs ?? env.statementTimeoutMs };
  const pool = new pg.Pool({
    connectionString: url,
    max: opts.max ?? 10,
    statement_timeout: opts.statementTimeoutMs ?? 15_000,
    idle_in_transaction_session_timeout: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: 'testpilot',
  });
  // An idle client losing its connection (DB restart) must not crash the process; the pool replaces it.
  pool.on('error', e => console.error('[testpilot] database connection error (contained):', e.message));
  return pool;
}

/** Runs fn in a transaction; rolls back on any error (and rethrows). */
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
