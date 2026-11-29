/** SCOPE-11: real outgoing email over SMTP (any provider), against a local SMTP server. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { randomBytes } from 'node:crypto';
import { parseSmtp, SmtpMailer } from '../src/accounts/mailer.js';
import { readConfig } from '../src/platform/main.js';

const got: Array<{ from: string; to: string; subject: string; text: string }> = [];
const servers: SMTPServer[] = [];
async function server(port: number, opts: object) {
  const s = new SMTPServer({ authOptional: false, allowInsecureAuth: true, logger: false,
    onAuth: (a, _s, cb) => a.username === 'mailer' && a.password === 'p@ss:w/rd' ? cb(null, { user: 'mailer' }) : cb(new Error('Invalid login')),
    onData: (stream, _s, cb) => { simpleParser(stream).then(m => { got.push({ from: m.from!.text.replace(/"/g, ''), to: (m.to as any).text, subject: m.subject!, text: m.text!.trim() }); cb(); }, cb); }, ...opts });
  await new Promise<void>(r => s.listen(port, '127.0.0.1', r)); servers.push(s);
}
before(async () => {
  await server(6091, { disabledCommands: ['STARTTLS'] });   // plain (only OK on this machine)
  await server(6092, {});                                    // STARTTLS with smtp-server's built-in self-signed certificate
});
after(() => { for (const s of servers) s.close(); });

const pw = encodeURIComponent('p@ss:w/rd');

test('parse: smtps / smtp, TLS required for any remote host, password decoded, clear errors without the password', () => {
  assert.deepEqual(parseSmtp(`smtps://mailer:${pw}@smtp.resend.com`, 'TestPilot <hi@x.io>'), { host: 'smtp.resend.com', port: 465, secure: true, requireTLS: false, auth: { user: 'mailer', pass: 'p@ss:w/rd' }, from: 'TestPilot <hi@x.io>' });
  const sub = parseSmtp(`smtp://mailer:${pw}@email-smtp.ap-south-1.amazonaws.com`, 'hi@x.io');
  assert.equal(sub.port, 587); assert.equal(sub.requireTLS, true, 'remote smtp:// must upgrade to TLS');
  assert.equal(parseSmtp('smtp://localhost:25', 'hi@x.io').requireTLS, false, 'local relay may be plain');
  for (const [url, from, re] of [[undefined, 'hi@x.io', /SMTP_URL is not set/], ['http://smtp.x.io', 'hi@x.io', /smtps:\/\/ or smtp:\/\//], ['not a url', 'hi@x.io', /not a valid/],
    ['smtps://smtp.x.io', 'hi@x.io', /user name and password/], [`smtps://mailer:${pw}@smtp.x.io`, undefined, /MAIL_FROM is not set/],
    [`smtps://mailer:${pw}@smtp.x.io`, 'hi@x.io\r\nBcc: all@x.io', /MAIL_FROM must be/], [`smtps://mailer:${pw}@smtp.x.io`, 'nobody', /MAIL_FROM must be/], [`smtps://mailer:${pw}@smtp.x.io`, 'TestPilot <hi@x.io', /MAIL_FROM must be/]] as const) {
    assert.throws(() => parseSmtp(url as any, from as any), (e: Error) => re.test(e.message) && !e.message.includes('p@ss'), String(url) + ' ' + from);
  }
});

test('production refuses to start without email; dev and worker-only machines don\'t need it', () => {
  const base = { DATABASE_URL: 'postgres://x', APP_URL: 'https://app.example.com', TP_SECRET_KEY: randomBytes(32).toString('hex') };
  assert.throws(() => readConfig(base), /no email provider: set SMTP_URL/);
  assert.throws(() => readConfig({ ...base, SMTP_URL: 'smtps://smtp.x.io' }), /user name and password/);
  assert.equal(readConfig({ ...base, SMTP_URL: `smtps://mailer:${pw}@smtp.x.io`, MAIL_FROM: 'hi@x.io' }).smtp?.host, 'smtp.x.io');
  assert.ok(readConfig({ ...base, APP_URL: 'http://localhost:4000', TP_DEV: '1' }));
  assert.ok(readConfig({ ...base, TP_ROLES: 'worker' }));
});

test('sends a real email; a wrong password is a clear start-up error', async () => {
  got.length = 0;
  const m = new SmtpMailer(parseSmtp(`smtp://mailer:${pw}@127.0.0.1:6091`, 'TestPilot <hi@x.io>'));
  await m.verify();
  await m.send({ to: 'zoe@x.io', subject: 'Confirm your email', text: 'Open https://app.test/verify-email?token=abc' });
  assert.deepEqual(got, [{ from: 'TestPilot <hi@x.io>', to: 'zoe@x.io', subject: 'Confirm your email', text: 'Open https://app.test/verify-email?token=abc' }]);
  const bad = new SmtpMailer(parseSmtp('smtp://mailer:wrong@127.0.0.1:6091', 'hi@x.io'));
  await assert.rejects(bad.verify(), (e: Error) => /could not log in to the email server 127\.0\.0\.1:6091/.test(e.message) && !e.message.includes('wrong'));
});

test('TLS is enforced: no plain-text fallback for remote hosts, and certificates are checked', async () => {
  got.length = 0;
  const remote = (port: number) => ({ host: '127.0.0.1', port, secure: false, requireTLS: true, auth: { user: 'mailer', pass: 'p@ss:w/rd' }, from: 'hi@x.io' });
  await assert.rejects(new SmtpMailer(remote(6091)).send({ to: 'a@x.io', subject: 's', text: 't' }), 'server without STARTTLS: refused, not sent in clear');
  await assert.rejects(new SmtpMailer(remote(6092)).send({ to: 'a@x.io', subject: 's', text: 't' }), /self.signed|certificate/i, 'untrusted certificate: refused');
  assert.equal(got.length, 0, 'nothing was delivered');
});
