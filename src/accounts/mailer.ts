/** Outgoing account emails (verification, password reset) and operator emails. Production: SmtpMailer (any provider with SMTP). */
import nodemailer from 'nodemailer';
export interface Mail { to: string; subject: string; text: string; }
export interface Mailer { send(m: Mail): Promise<void>; }

/** Development: prints emails to the server log (never in production: links are login-equivalent). */
export class ConsoleMailer implements Mailer {
  async send(m: Mail) { console.log(`[mail to ${m.to}] ${m.subject}\n${m.text}`); }
}

/** Tests: keeps emails in memory. */
export class MemoryMailer implements Mailer {
  sent: Mail[] = [];
  failNext = false;
  async send(m: Mail) { if (this.failNext) { this.failNext = false; throw new Error('mail provider down'); } this.sent.push(m); }
  last(to: string) { return [...this.sent].reverse().find(m => m.to === to); }
  link(to: string, path: string) { const t = this.last(to)?.text.match(new RegExp(`${path.replace(/[/?]/g, '\\$&')}\\?token=([A-Za-z0-9_-]+)`)); return t?.[1]; }
}

export interface SmtpSettings { host: string; port: number; secure: boolean; requireTLS: boolean; auth?: { user: string; pass: string }; from: string; }
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
/** SMTP_URL = smtps://user:pass@host:465 (TLS from the start) or smtp://user:pass@host:587 (STARTTLS, required unless the host is this machine).
 *  Throws plain-words errors that never include the password. */
export function parseSmtp(url: string | undefined, from: string | undefined): SmtpSettings {
  const fail = (m: string): never => { throw new Error(m); };
  if (!url) return fail('SMTP_URL is not set');
  let u: URL; try { u = new URL(url); } catch { return fail('SMTP_URL is not a valid address (example: smtps://user:password@smtp.example.com:465)'); }
  if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') fail('SMTP_URL must start with smtps:// or smtp://');
  if (!u.hostname) fail('SMTP_URL has no host');
  const secure = u.protocol === 'smtps:';
  const port = u.port ? Number(u.port) : secure ? 465 : 587;
  const local = LOCAL.has(u.hostname);
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  if (!local && !user) fail('SMTP_URL needs a user name and password (smtps://user:password@host:465)');
  if (!from) return fail('MAIL_FROM is not set (example: TestPilot <hello@yourdomain.com>)');
  if (/[\r\n]/.test(from) || !/^([^<>@]{0,100}<)?[^\s<>@]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}>?$/.test(from.trim()) || (from.includes('<') !== from.includes('>'))) fail('MAIL_FROM must be an address like hello@yourdomain.com or TestPilot <hello@yourdomain.com>');
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port, secure, requireTLS: !secure && !local, auth: user ? { user, pass } : undefined, from: from.trim() };
}

/** Sends through any SMTP provider (Resend, Postmark, Amazon SES, Brevo, Zoho...). Certificates are always checked. */
export class SmtpMailer implements Mailer {
  private t: ReturnType<typeof nodemailer.createTransport>;
  constructor(readonly settings: SmtpSettings) {
    this.t = nodemailer.createTransport({ host: settings.host, port: settings.port, secure: settings.secure, requireTLS: settings.requireTLS, auth: settings.auth,
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000, tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' } });
  }
  /** Start-up check: can we connect and log in? Plain words, no password. */
  async verify() {
    try { await this.t.verify(); }
    catch (e: any) { const why = String(e?.response ?? e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
      throw new Error(`could not log in to the email server ${this.settings.host}:${this.settings.port} (SMTP_URL): ${why}`); }
  }
  async send(m: Mail) { await this.t.sendMail({ from: this.settings.from, to: m.to, subject: m.subject, text: m.text }); }
}
