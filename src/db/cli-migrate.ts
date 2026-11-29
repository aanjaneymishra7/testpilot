/** npm run db:migrate  — applies pending migrations to DATABASE_URL (safe to run from several servers at once). */
import { createDb } from './db.js';
import { migrate } from './migrate.js';
let db;
try {
  db = createDb();
  const applied = await migrate(db);
  console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database is up to date');
} catch (e: any) {
  console.error(`Migration failed: ${e.message}`); process.exitCode = 1;
} finally { await db?.end().catch(() => {}); }
