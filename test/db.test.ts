/** Phase 2A step 1: migrations + schema, on a REAL Postgres. Each test uses its own throwaway database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createDb, withTx, type Db } from '../src/db/db.js';
import { migrate, loadMigrations, MIGRATIONS_DIR } from '../src/db/migrate.js';

import { freshDb, needsPg, trackPool } from './helpers/pg.js';
const pools = { push: (...p: Db[]) => p.forEach(trackPool) };

const copyMigrations = () => { const d = mkdtempSync(join(tmpdir(), 'tp-mig-')); for (const m of ['001_initial.sql']) copyFileSync(join(MIGRATIONS_DIR, m), join(d, m)); return d; };
const one = async (db: Db, sql: string, p: any[] = []) => (await db.query(sql, p)).rows[0];

// ---------- migration runner ----------
test('migrate: applies on a fresh database, then is a no-op the second time', needsPg, async () => {
  const db = await freshDb({ migrate: false });
  const all = (await loadMigrations()).map(m => m.version);
  assert.deepEqual(await migrate(db), all);
  assert.deepEqual(await migrate(db), []);
  const t = (await db.query(`select table_name from information_schema.tables where table_schema='public' order by 1`)).rows.map(r => r.table_name);
  for (const x of ['users', 'orgs', 'memberships', 'sessions', 'auth_tokens', 'invites', 'api_keys', 'domains', 'runs', 'findings', 'run_files', 'schema_migrations']) assert.ok(t.includes(x), x);
});

test('migrate: several servers starting at once apply each migration exactly once', needsPg, async () => {
  const db = await freshDb({ migrate: false });
  const others = [createDb((db as any).options.connectionString), createDb((db as any).options.connectionString)]; pools.push(...others);
  const res = await Promise.all([migrate(db), migrate(others[0]), migrate(others[1])]);
  assert.deepEqual(res.flat().sort((a, b) => a - b), (await loadMigrations()).map(m => m.version));
  assert.equal((await one(db, 'select count(*)::int n from schema_migrations')).n, (await loadMigrations()).length);
});

test('migrate: a failing migration is rolled back completely and reported; fixing it then applies', needsPg, async () => {
  const db = await freshDb({ migrate: false });
  const dir = copyMigrations();
  writeFileSync(join(dir, '002_broken.sql'), 'CREATE TABLE half_done (x int); SELECT * FROM table_that_does_not_exist;');
  await assert.rejects(migrate(db, dir), /002_broken failed and was rolled back/);
  assert.equal((await one(db, `select to_regclass('half_done') t`)).t, null, 'no partial table left');
  assert.deepEqual((await db.query('select version from schema_migrations')).rows.map(r => r.version), [1]);
  writeFileSync(join(dir, '002_broken.sql'), 'CREATE TABLE half_done (x int);');
  assert.deepEqual(await migrate(db, dir), [2]);
});

test('migrate: editing an applied migration, gaps, bad names and unknown DB versions are refused', needsPg, async () => {
  const db = await freshDb({ migrate: false });
  const dir = copyMigrations();
  await migrate(db, dir);
  writeFileSync(join(dir, '001_initial.sql'), '-- edited\n' + (await import('node:fs')).readFileSync(join(MIGRATIONS_DIR, '001_initial.sql'), 'utf8'));
  await assert.rejects(migrate(db, dir), /was changed after it was applied/);
  const gap = copyMigrations(); writeFileSync(join(gap, '003_x.sql'), 'select 1');
  await assert.rejects(loadMigrations(gap), /without gaps/);
  const bad = copyMigrations(); writeFileSync(join(bad, '2_x.sql'), 'select 1');
  await assert.rejects(loadMigrations(bad), /Bad migration file name/);
  await db.query(`insert into schema_migrations values (99, 'future', 'x')`);
  await assert.rejects(migrate(db), /migration 99 that is not in this code/);
});

// ---------- schema rules ----------
async function seed(db: Db) {
  const u = await one(db, `insert into users (email, password_hash) values ($1, 'x') returning id`, ['a' + randomBytes(3).toString('hex') + '@x.io']);
  const a = await one(db, `insert into orgs (name) values ('A') returning id`);
  const b = await one(db, `insert into orgs (name) values ('B') returning id`);
  const runA = await one(db, `insert into runs (org_id, target_url, config) values ($1, 'https://a.io', '{}') returning id`, [a.id]);
  const runB = await one(db, `insert into runs (org_id, target_url, config) values ($1, 'https://b.io', '{}') returning id`, [b.id]);
  const keyB = await one(db, `insert into api_keys (org_id, name, prefix, key_hash) values ($1, 'k', 'tp_live_Ab12Cd', $2) returning id`, [b.id, randomBytes(32)]);
  return { u: u.id, a: a.id, b: b.id, runA: runA.id, runB: runB.id, keyB: keyB.id };
}

test('schema: data can never be linked across orgs (findings, files, runs made by another org\'s key)', needsPg, async () => {
  const db = await freshDb(); const s = await seed(db);
  await db.query(`insert into findings (run_id, org_id, severity, type, message) values ($1, $2, 'major', 't', 'ok')`, [s.runA, s.a]);
  await assert.rejects(db.query(`insert into findings (run_id, org_id, severity, type, message) values ($1, $2, 'major', 't', 'x')`, [s.runA, s.b]), /foreign key/);
  await assert.rejects(db.query(`insert into run_files (run_id, org_id, name, size, content_type) values ($1, $2, 'report.md', 1, 'text/markdown')`, [s.runA, s.b]), /foreign key/);
  await assert.rejects(db.query(`insert into runs (org_id, target_url, config, created_by_key) values ($1, 'https://a.io', '{}', $2)`, [s.a, s.keyB]), /foreign key/);
  await db.query(`insert into runs (org_id, target_url, config, created_by_key) values ($1, 'https://b.io', '{}', $2)`, [s.b, s.keyB]);
});

test('schema: values are validated by the database too (emails, roles, statuses, file names, hosts, key prefixes)', needsPg, async () => {
  const db = await freshDb(); const s = await seed(db);
  const bad = async (sql: string, p: any[]) => assert.rejects(db.query(sql, p), /violates|invalid/, sql + JSON.stringify(p));
  await bad(`insert into users (email, password_hash) values ($1, 'x')`, ['Upper@X.io']);
  await bad(`insert into users (email, password_hash) values ($1, 'x')`, ['no-at-sign']);
  const e = (await one(db, 'select email from users')).email;
  await bad(`insert into users (email, password_hash) values ($1, 'x')`, [e]);                         // duplicate
  await bad(`insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')`, [s.a, s.u]);
  await bad(`update runs set status = 'weird' where id = $1`, [s.runA]);
  for (const n of ['../etc/passwd', '/abs', 'a/../b', 'a/./b', '..', 'a//b', 'x\\y', ''])
    await bad(`insert into run_files (run_id, org_id, name, size, content_type) values ($1, $2, $3, 1, 't')`, [s.runA, s.a, n]);
  await db.query(`insert into run_files (run_id, org_id, name, size, content_type) values ($1, $2, 'screenshots/page-1.png', 1, 'image/png')`, [s.runA, s.a]);
  for (const h of ['localhost', '*.x.com', 'X.com', 'a..b.com', '-a.com', 'a.com/', 'a.com:80'])
    await bad(`insert into domains (org_id, host, token) values ($1, $2, $3)`, [s.a, h, 'x'.repeat(32)]);
  await bad(`insert into domains (org_id, host, token) values ($1, 'ok.com', 'short')`, [s.a]);
  await bad(`insert into api_keys (org_id, name, prefix, key_hash) values ($1, 'k', 'secretkey', $2)`, [s.a, randomBytes(32)]);
  await bad(`insert into sessions (token_hash, user_id, csrf_token, expires_at) values ($1, $2, 'c', now())`, [randomBytes(10), s.u]);
});

test('schema: a finished run can never keep its test credentials; a running one may', needsPg, async () => {
  const db = await freshDb(); const s = await seed(db);
  await db.query(`update runs set status = 'running', secrets_enc = $2 where id = $1`, [s.runA, randomBytes(40)]);
  await assert.rejects(db.query(`update runs set status = 'passed', finished_at = now() where id = $1`, [s.runA]), /violates check/);
  await db.query(`update runs set status = 'passed', finished_at = now(), secrets_enc = null where id = $1`, [s.runA]);
  await assert.rejects(db.query(`update runs set status = 'failed' where id = $1 and finished_at is not null and false or id = $2`, [s.runA, s.runB]), /violates check/); // finished without finished_at
});

test('schema: deleting an org removes everything it owns, and nothing of other orgs; its users stay', needsPg, async () => {
  const db = await freshDb(); const s = await seed(db);
  await db.query(`insert into memberships (org_id, user_id, role) values ($1, $2, 'owner'), ($3, $2, 'member')`, [s.a, s.u, s.b]);
  await db.query(`insert into findings (run_id, org_id, severity, type, message) values ($1, $2, 'major', 't', 'm')`, [s.runA, s.a]);
  await db.query(`insert into domains (org_id, host, token) values ($1, 'a.io', $2)`, [s.a, 'y'.repeat(32)]);
  await db.query('delete from orgs where id = $1', [s.a]);
  const n = async (t: string) => (await one(db, `select count(*)::int n from ${t}`)).n;
  assert.equal(await n('runs'), 1); assert.equal(await n('findings'), 0); assert.equal(await n('domains'), 0);
  assert.equal(await n('memberships'), 1); assert.equal(await n('api_keys'), 1); assert.equal(await n('users'), 1);
});

// ---------- connection behaviour ----------
test('db: slow statements are cut off by the timeout, the pool keeps working; transactions roll back on error', needsPg, async () => {
  const db = await freshDb({ statementTimeoutMs: 300 });
  await assert.rejects(db.query('select pg_sleep(2)'), /statement timeout/);
  assert.equal((await one(db, 'select 1 as x')).x, 1);
  await assert.rejects(withTx(db, async tx => { await tx.query(`insert into orgs (name) values ('tx')`); throw new Error('boom'); }), /boom/);
  assert.equal((await one(db, `select count(*)::int n from orgs where name = 'tx'`)).n, 0);
  const r = await withTx(db, async tx => (await tx.query(`insert into orgs (name) values ('tx') returning id`)).rows[0].id);
  assert.ok(r);
});

test('db: no DATABASE_URL -> clear error, not a crash later', () => {
  const old = process.env.DATABASE_URL; delete process.env.DATABASE_URL;
  try { assert.throws(() => createDb(), /DATABASE_URL is not set/); } finally { if (old) process.env.DATABASE_URL = old; }
});
