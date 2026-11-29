import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { randomBytes } from 'node:crypto';
import { extractOtp, extractLink } from './extract.js';

export interface Mail { to: string[]; from: string; subject: string; text: string; html: string; receivedAt: number; }

export interface OtpSource {
  /** An address/number the bot can sign up with. */
  newAddress(): string;
  /** Waits for a message to `to` received after `since`, returns the OTP. */
  waitForOtp(to: string, opts?: { since?: number; timeoutMs?: number; length?: number; from?: RegExp }): Promise<string>;
}

/**
 * Built-in catch-all SMTP inbox. Point your staging app's SMTP at it
 * (host = this server, port = 2525, no auth) and every email lands here.
 * For production-like setups use a real provider adapter (Mailosaur/MailSlurp) with the same interface.
 */
export class TestInbox implements OtpSource {
  private mails: Mail[] = [];
  private waiters: Array<() => void> = [];
  private server: SMTPServer;

  private domain: string;
  constructor(domain = 'testpilot.local', private limits = { maxMessageBytes: 1024 * 1024, maxMessages: 500, ttlMs: 60 * 60_000 }) {
    this.domain = domain.toLowerCase();
    this.server = new SMTPServer({
      authOptional: true, disabledCommands: ['STARTTLS'], logger: false,
      size: limits.maxMessageBytes,                                   // advertised + enforced below
      onRcptTo: (addr, _session, cb) => {                             // only our own test domain: not a mail sink for the world
        if (addr.address.toLowerCase().endsWith('@' + this.domain)) return cb();
        const e: any = new Error(`Recipient not accepted: only @${this.domain}`); e.responseCode = 550; cb(e);
      },
      onData: (stream, session, cb) => {
        simpleParser(stream).then(p => {
          if ((stream as any).sizeExceeded) { const e: any = new Error('Message too large'); e.responseCode = 552; return cb(e); }
          const to = (session.envelope.rcptTo || []).map(r => r.address.toLowerCase());
          this.mails.push({ to, from: p.from?.text ?? '', subject: p.subject ?? '', text: (p.text ?? '').slice(0, 64 * 1024), html: ((p.html || '') as string).slice(0, 64 * 1024), receivedAt: Date.now() });
          this.prune();
          this.waiters.splice(0).forEach(w => w());
          cb();
        }).catch(cb);
      },
    });
  }

  /** Bounded memory: drop expired mail and keep only the newest maxMessages. */
  private prune() {
    const cutoff = Date.now() - this.limits.ttlMs;
    this.mails = this.mails.filter(m => m.receivedAt >= cutoff).slice(-this.limits.maxMessages);
  }

  /** Loopback only unless SMTP_ALLOW_REMOTE=1 (the inbox has no auth: anyone who can reach it can inject mail). */
  listen(port = 2525, host = '127.0.0.1') {
    const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    if (!loopback && process.env.SMTP_ALLOW_REMOTE !== '1') return Promise.reject(new Error(`Refusing to expose the test inbox on ${host}: set SMTP_ALLOW_REMOTE=1 (and firewall it to your staging app) if you really need this`));
    return new Promise<void>((resolve, reject) => {
      const onErr = (e: any) => reject(new Error(`Test inbox could not listen on ${host}:${port}: ${e.code ?? e.message}`));
      this.server.once('error', onErr);
      this.server.listen(port, host, () => { this.server.off('error', onErr); this.server.on('error', () => {}); resolve(); });
    });
  }
  close() { return new Promise<void>(r => this.server.close(() => r())); }

  newAddress() { return `qa+${randomBytes(4).toString('hex')}@${this.domain}`; }
  all() { return [...this.mails]; }

  async waitForMail(to: string, opts: { since?: number; timeoutMs?: number; from?: RegExp } = {}): Promise<Mail> {
    const deadline = Date.now() + (opts.timeoutMs ?? 30000);
    const since = opts.since ?? 0;
    for (;;) {
      const m = [...this.mails].reverse().find(m => m.to.includes(to.toLowerCase()) && m.receivedAt >= since && (!opts.from || opts.from.test(m.from)));
      if (m) return m;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`No email for ${to} within timeout`);
      await new Promise<void>(r => { const t = setTimeout(r, left); this.waiters.push(() => { clearTimeout(t); r(); }); });
    }
  }

  async waitForOtp(to: string, opts: { since?: number; timeoutMs?: number; length?: number; from?: RegExp } = {}) {
    const m = await this.waitForMail(to, opts);
    const code = extractOtp(`${m.subject} ${m.text || m.html}`, { length: opts.length });
    if (!code) throw new Error(`Email to ${to} had no OTP: "${m.subject}"`);
    return code;
  }

  async waitForLink(to: string, opts: { since?: number; timeoutMs?: number; pattern?: RegExp } = {}) {
    const m = await this.waitForMail(to, opts);
    const link = extractLink(m.html || m.text, opts.pattern);
    if (!link) throw new Error(`Email to ${to} had no link`);
    return link;
  }
}
