/**
 * Migration runner.
 *  - Files: src/db/migrations/NNN_name.sql, applied in number order, each in its own transaction (all or nothing).
 *  - Safe to run twice, and safe when several servers start at once: a Postgres advisory lock lets only one apply.
 *  - Applied files are fingerprinted (SHA-256): editing a migration that already ran is refused instead of silently
 *    leaving databases that differ. Fix forward with a new migration.
 */
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const LOCK_KEY = 815_200_001; // any constant; shared by every TestPilot process

export interface Migration { version: number; name: string; sql: string; checksum: string; }

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
  const out: Migration[] = [];
  for (const f of files) {
    const m = f.match(/^(\d{3})_([a-z0-9_]+)\.sql$/);
    if (!m) throw new Error(`Bad migration file name "${f}" (expected NNN_name.sql)`);
    const sql = await readFile(join(dir, f), 'utf8');
    out.push({ version: Number(m[1]), name: m[2], sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  out.forEach((m, i) => { if (m.version !== i + 1) throw new Error(`Migrations must be numbered 001, 002... without gaps or duplicates (found ${String(m.version).padStart(3, '0')} at position ${i + 1})`); });
  return out;
}

/** Applies pending migrations. Returns the versions applied by THIS call. */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<number[]> {
  const all = await loadMigrations(dir);
  const c = await db.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]); // other runners wait here, then see everything applied
    try {
      await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version int PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      const done = new Map((await c.query('SELECT version, name, checksum FROM schema_migrations')).rows.map(r => [r.version as number, r]));
      for (const v of done.keys()) if (!all.some(m => m.version === v)) throw new Error(`Database has migration ${v} that is not in this code (older code against a newer database?)`);
      const applied: number[] = [];
      for (const m of all) {
        const prev = done.get(m.version);
        if (prev) {
          if (prev.checksum !== m.checksum) throw new Error(`Migration ${String(m.version).padStart(3, '0')}_${m.name} was changed after it was applied. Never edit applied migrations: add a new one.`);
          continue;
        }
        await c.query('BEGIN');
        try {
          await c.query(m.sql);
          await c.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [m.version, m.name, m.checksum]);
          await c.query('COMMIT');
        } catch (e: any) {
          await c.query('ROLLBACK').catch(() => {});
          throw new Error(`Migration ${String(m.version).padStart(3, '0')}_${m.name} failed and was rolled back: ${e.message}`);
        }
        applied.push(m.version);
      }
      return applied;
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    }
  } finally {
    c.release();
  }
}
