/** Production entry point: refuses unsafe configuration; starts, serves, and shuts down cleanly. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readConfig } from '../src/platform/main.js';
import { freshDb, ADMIN_URL, needsPg } from './helpers/pg.js';
const nonRoot = { skip: process.getuid?.() === 0 && 'browser needs non-root' };

const KEY = randomBytes(32).toString('hex');
const ok = { DATABASE_URL: 'postgres://x', APP_URL: 'https://app.example.com', TP_SECRET_KEY: KEY, SMTP_URL: 'smtps://u:p@smtp.example.com', MAIL_FROM: 'hello@example.com' };

test('config: refuses to start when something unsafe or missing', () => {
  assert.ok(readConfig(ok));
  const bad: Array<[Record<string, string | undefined>, RegExp]> = [
    [{ DATABASE_URL: undefined }, /DATABASE_URL/], [{ APP_URL: undefined }, /APP_URL is not set/], [{ APP_URL: 'http://app.example.com' }, /must be https/],
    [{ TP_SECRET_KEY: undefined }, /TP_SECRET_KEY/], [{ TP_SECRET_KEY: 'short' }, /TP_SECRET_KEY/], [{ TP_TRUST_PROXY: 'true' }, /TP_TRUST_PROXY=true/],
    [{ TP_RUNNER: 'inprocess' }, /WITHOUT container isolation/], [{ TP_RUNNER: 'magic' }, /docker or inprocess/], [{ TP_ROLES: 'web,root' }, /unknown role/],
    [{ TP_ROLES: 'smtp' }, /INBOX_DOMAIN/], [{ TP_RETENTION_HOURS: '-1' }, /RETENTION/],
    [{ TP_WORKERS: 'lots' }, /TP_WORKERS/], [{ TP_WORKERS: '0' }, /TP_WORKERS/], [{ SMTP_PORT: '99999' }, /SMTP_PORT/], [{ TP_SHUTDOWN_GRACE_SEC: '-5' }, /GRACE/], [{ TP_METRICS_TOKEN: 'short' }, /METRICS_TOKEN/],
  ];
  for (const [env, re] of bad) assert.throws(() => readConfig({ ...ok, ...env } as any), re, JSON.stringify(env));
  assert.equal(readConfig({ ...ok, APP_URL: 'http://localhost:4000', TP_DEV: '1', TP_RUNNER: 'inprocess' }).runner, 'inprocess', 'dev mode allows both');
});

test('smoke: `npm run platform` migrates, serves the dashboard and API, and stops cleanly on SIGTERM', { ...needsPg, ...nonRoot }, async () => {
  const db = await freshDb({ migrate: false });
  const url = (db as any).options.connectionString as string;
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/platform/main.ts'], { env: { ...process.env, DATABASE_URL: url, APP_URL: 'http://127.0.0.1:4981', TP_SECRET_KEY: KEY, TP_DEV: '1', TP_RUNNER: 'inprocess',
    TP_MIGRATE: '1', PORT: '4981', HOST: '127.0.0.1', TP_ROLES: 'web,worker,scheduler' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
  const exited = new Promise<number | null>(r => p.on('exit', c => r(c)));
  try {
    let up = false;
    for (let i = 0; i < 80 && !up; i++) { await new Promise(r => setTimeout(r, 250)); up = await fetch('http://127.0.0.1:4981/login').then(r => r.ok, () => false); }
    assert.ok(up, out);
    assert.match(out, /Applied migrations/);
    assert.equal((await fetch('http://127.0.0.1:4981/v1/whoami')).status, 401);
    assert.equal((await fetch('http://127.0.0.1:4981/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@x.io', password: 'correct-Horse-battery-9' }) })).status, 202);
    p.kill('SIGTERM');
    assert.equal(await Promise.race([exited, new Promise(r => setTimeout(() => r('timeout'), 15_000))]), 0, 'clean exit');
  } finally { try { p.kill('SIGKILL'); } catch {} }
  assert.ok(ADMIN_URL);
});
