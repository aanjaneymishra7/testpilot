/** SCOPE-11: the deploy kit's shell scripts (email alerts, health check, backup + restore). Runs without root or systemd. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { needsPg, freshDb, ADMIN_URL } from './helpers/pg.js';

const D = 'deploy';
const got: Array<{ to: string; subject: string; text: string; user?: string }> = [];
const servers: SMTPServer[] = [];
const PASS = 'p@ss:w/rd"\\$x';   // characters that break naive shell/URL handling
before(async () => {
  for (const [port, host, extra] of [[6093, '127.0.0.1', {}], [6094, '127.0.0.2', {}]] as const) {
    const s = new SMTPServer({ disabledCommands: ['STARTTLS'], allowInsecureAuth: true, authOptional: false, logger: false,
      onAuth: (a, _s, cb) => a.username === 'ops-mailer' && a.password === PASS ? cb(null, { user: a.username }) : cb(new Error('Invalid login')),
      onData: (st, ses, cb) => { simpleParser(st).then(m => { got.push({ to: (m.to as any).text, subject: m.subject!, text: m.text!.trim(), user: ses.user as any }); cb(); }, cb); }, ...extra });
    await new Promise<void>(r => s.listen(port, host, r)); servers.push(s);
  }
});
after(() => { for (const s of servers) s.close(); });

/** Async (spawnSync would block this process, and with it the SMTP/HTTP servers the scripts talk to). */
function sh(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise(res => { const p = spawn('bash', args, { env }); let stdout = '', stderr = '';
    p.stdout.on('data', d => stdout += d); p.stderr.on('data', d => stderr += d);
    const k = setTimeout(() => p.kill('SIGKILL'), 120_000); p.on('close', status => { clearTimeout(k); res({ status, stdout, stderr }); }); });
}
function sandbox(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-deploy-'));
  const envFile = join(dir, 'env'); writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  mkdirSync(join(dir, 'data', 'output'), { recursive: true });
  const vars = { ...process.env, TP_ENV_FILE: envFile, TP_DATA_DIR: join(dir, 'data'), TP_BACKUP_DIR: join(dir, 'backups'), TP_SETUP_NO_SYSTEMD: '1' };
  const run = (script: string, args: string[] = [], extra: Record<string, string> = {}) => sh([join(D, script), ...args], { ...vars, ...extra });
  const notify = (subject: string, text: string) => sh(['-c', `. ${D}/lib.sh; notify "$1" "$2"`, 'x', subject, text], vars);
  return { dir, run, notify };
}
const smtpUrl = (host = '127.0.0.1', port = 6093) => `smtp://ops-mailer:${encodeURIComponent(PASS)}@${host}:${port}`;
const tick = () => new Promise(r => setTimeout(r, 300));

test('all deploy scripts pass shellcheck', { skip: spawnSync('shellcheck', ['--version']).status !== 0 && 'shellcheck not installed' }, () => {
  const files = readdirSync(D).filter(f => f.endsWith('.sh')).map(f => join(D, f)).concat('infra/egress-firewall.sh');
  const r = spawnSync('shellcheck', ['-x', '-S', 'warning', ...files], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
});

test('alert email: same SMTP_URL as the app (tricky password works), header injection stripped, password never printed', async () => {
  got.length = 0;
  const { notify } = sandbox({ SMTP_URL: smtpUrl(), MAIL_FROM: 'TestPilot <hello@x.io>', TP_OPS_EMAIL: 'ops@x.io' });
  const r = await notify('Disk full\r\nBcc: everyone@x.io', 'Disk is 91% full');
  await tick();
  assert.equal(r.status, 0, r.stderr); assert.ok(!(r.stdout + r.stderr).includes('p@ss'));
  assert.deepEqual(got, [{ to: 'ops@x.io', subject: '[TestPilot] Disk fullBcc: everyone@x.io', text: 'Disk is 91% full', user: 'ops-mailer' }]);
  // wrong password: says so, still no password in output
  got.length = 0;
  const bad = await sandbox({ SMTP_URL: 'smtp://ops-mailer:nope@127.0.0.1:6093', MAIL_FROM: 'hello@x.io', TP_OPS_EMAIL: 'ops@x.io' }).notify('x', 'y');
  await tick(); assert.match(bad.stderr, /could not send email/); assert.ok(!bad.stderr.includes('nope')); assert.equal(got.length, 0);
  // no email configured: prints the message instead of failing the caller
  const none = await sandbox({}).notify('Backup FAILED', 'z'); assert.equal(none.status, 0); assert.match(none.stderr, /message was: Backup FAILED/);
});

test('alert email to a remote host over plain smtp:// is refused (TLS required), like the app', async () => {
  got.length = 0;
  const r = await sandbox({ SMTP_URL: smtpUrl('127.0.0.2', 6094), MAIL_FROM: 'hello@x.io', TP_OPS_EMAIL: 'ops@x.io' }).notify('s', 't');
  await tick(); assert.match(r.stderr, /could not send email/); assert.equal(got.length, 0, 'not sent in clear text');
});

test('health check: alerts once after 2 failures, once on recovery; backup age is checked after the first day', async () => {
  got.length = 0;
  const s = sandbox({ SMTP_URL: smtpUrl(), MAIL_FROM: 'hello@x.io', TP_OPS_EMAIL: 'ops@x.io' });
  const http = await import('node:http'); let up = false;
  const srv = http.createServer((_q, res) => { res.statusCode = up ? 200 : 503; res.end(); }); await new Promise<void>(r => srv.listen(6095, '127.0.0.1', r));
  try {
    const hc = () => s.run('healthcheck.sh', [], { TP_HEALTH_URL: 'http://127.0.0.1:6095' });
    mkdirSync(join(s.dir, 'backups'), { recursive: true }); writeFileSync(join(s.dir, 'backups', '.installed'), String(Math.floor(Date.now() / 1000)));
    up = true; assert.equal((await hc()).status, 0, 'healthy, and inside the first-day grace for backups');
    up = false; assert.equal((await hc()).status, 1); await tick(); assert.equal(got.length, 0, 'one failure: no email yet');
    assert.equal((await hc()).status, 1); await tick(); assert.equal(got.length, 1); assert.match(got[0].subject, /Problem on/); assert.match(got[0].text, /not answering/);
    await hc(); await hc(); await tick(); assert.equal(got.length, 1, 'no repeat while still down');
    up = true; assert.equal((await hc()).status, 0); await tick(); assert.equal(got.length, 2); assert.match(got[1].subject, /Recovered on/);
    assert.equal((await hc()).status, 0); await tick(); assert.equal(got.length, 2, 'recovery said once');
    writeFileSync(join(s.dir, 'backups', '.installed'), String(Math.floor(Date.now() / 1000) - 27 * 3600));
    const old = await hc(); assert.equal(old.status, 1); assert.match(old.stderr, /No successful backup for 27 hours/);
    writeFileSync(join(s.dir, 'backups', '.last-ok'), String(Math.floor(Date.now() / 1000) - 3600)); assert.equal((await hc()).status, 0, 'recent backup: fine');
    assert.match((await s.run('healthcheck.sh', [], { TP_HEALTH_URL: 'http://127.0.0.1:6095', TP_DISK_ALERT_PCT: '0' })).stderr, /Disk is \d+% full/);
  } finally { srv.close(); }
});

test('backup then restore brings back the database and the visual baselines; old backups are pruned', needsPg, async () => {
  const db = await freshDb(); const name = (await db.query('select current_database() d')).rows[0].d;
  const url = ADMIN_URL.replace('/postgres?', `/${name}?`);
  const s = sandbox({ DATABASE_URL: url, BACKUP_KEEP: '2' });
  await db.query(`insert into users (email, password_hash) values ('keep@x.io', 'h')`);
  mkdirSync(join(s.dir, 'data', 'output', 'baselines', 'p1'), { recursive: true }); writeFileSync(join(s.dir, 'data', 'output', 'baselines', 'p1', 'home.png'), 'PNG-1');
  const b = await s.run('backup.sh'); assert.equal(b.status, 0, b.stderr + b.stdout);
  const dump = b.stdout.match(/backup ok: (\S+\.dump)/)![1];
  assert.ok(existsSync(dump.replace(/\.dump$/, '.baselines.tar.gz')));
  assert.ok(!readFileSync(dump).includes('TP_SECRET_KEY'), 'secret key not in the backup');
  await db.query(`delete from users; insert into users (email, password_hash) values ('later@x.io', 'h')`);
  writeFileSync(join(s.dir, 'data', 'output', 'baselines', 'p1', 'home.png'), 'PNG-CHANGED');
  await db.end?.().catch(() => {});
  const r = await s.run('restore.sh', [dump, '--yes']); assert.equal(r.status, 0, r.stderr);
  const db2 = new (await import('pg')).default.Client(url); await db2.connect();
  try { assert.deepEqual((await db2.query('select email from users order by email')).rows.map(x => x.email), ['keep@x.io']); } finally { await db2.end(); }
  assert.equal(readFileSync(join(s.dir, 'data', 'output', 'baselines', 'p1', 'home.png'), 'utf8'), 'PNG-1');
  for (let i = 0; i < 2; i++) { await new Promise(r => setTimeout(r, 1100)); assert.equal((await s.run('backup.sh')).status, 0); }
  assert.equal(readdirSync(join(s.dir, 'backups')).filter(f => f.endsWith('.dump')).length, 2, 'BACKUP_KEEP=2');
  assert.ok(!existsSync(dump), 'oldest one removed (with its baselines archive)'); assert.ok(!existsSync(dump.replace(/\.dump$/, '.baselines.tar.gz')));
  assert.notEqual((await s.run('restore.sh', ['/nonexistent.dump', '--yes'])).status, 0);
});

test('a failing backup alerts the operator and leaves no half-written file', needsPg, async () => {
  got.length = 0;
  const s = sandbox({ DATABASE_URL: 'postgres://nobody:secretpw@127.0.0.1:1/none', SMTP_URL: smtpUrl(), MAIL_FROM: 'hello@x.io', TP_OPS_EMAIL: 'ops@x.io' });
  const r = await s.run('backup.sh'); assert.notEqual(r.status, 0);
  await tick(); assert.equal(got.length, 1); assert.match(got[0].subject, /Backup FAILED/); assert.ok(!got[0].text.includes('secretpw'));
  assert.deepEqual(readdirSync(join(s.dir, 'backups')).filter(f => f.startsWith('tp-')), []);
});
