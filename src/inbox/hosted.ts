/**
 * Hosted email OTP inbox (SCOPE-2.md step 7).
 *  - Each run that needs email OTP gets ONE random address  run-<20 random chars>@INBOX_DOMAIN  registered for that run.
 *  - The SMTP server accepts mail only for registered, unexpired addresses (550 for anything else: not an open sink),
 *    at most 256 KB per message, 50 messages per address.
 *  - A run can only read its own address; when the run ends the address and all its mail are deleted.
 *  - Mail is stored in Postgres, so the SMTP server and the workers can run as separate processes / machines.
 */
import { randomInt } from 'node:crypto';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import type { Db } from '../db/db.js';
import type { OtpSource } from '../otp/inbox.js';
import { extractOtp } from '../otp/extract.js';

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
const MAX_BYTES = 256 * 1024;
const MAX_PER_ADDRESS = 50;
const MAX_BODY = 64 * 1024;
export const addressRe = (domain: string) => new RegExp(`^run-[a-z0-9]{20}@${domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

export type RunInboxSource = OtpSource & { address: string };

/** Creates the run's address. Returns an OtpSource bound to it and a cleanup that deletes address + mail. */
export async function createRunInbox(db: Db, run: { id: string; orgId: string }, o: { domain: string; ttlMs?: number; pollMs?: number; now?: () => Date }) {
  const address = `run-${Array.from({ length: 20 }, () => ALNUM[randomInt(36)]).join('')}@${o.domain.toLowerCase()}`;
  const now = o.now?.() ?? new Date();
  await db.query(`INSERT INTO inbox_addresses (address, run_id, org_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [address, run.id, run.orgId, new Date(now.getTime() + (o.ttlMs ?? 2 * 3_600_000)), now]);
  const source: RunInboxSource = {
    address,
    newAddress: () => address,
    async waitForOtp(to, opts = {}) {
      if (String(to).toLowerCase() !== address) throw new Error('This run can only read its own inbox address');
      const deadline = Date.now() + Math.min(Math.max(opts.timeoutMs ?? 60_000, 1000), 180_000);
      const since = new Date(opts.since ?? 0);
      for (;;) {
        const rows = (await db.query(`SELECT from_addr, subject, body FROM inbox_messages WHERE address = $1 AND received_at >= $2 ORDER BY received_at DESC, id DESC LIMIT 20`, [address, since])).rows;
        for (const m of rows) {
          if (opts.from && !opts.from.test(m.from_addr)) continue;
          const code = extractOtp(`${m.subject} ${m.body}`, { length: opts.length });
          if (code) return code;
        }
        if (Date.now() >= deadline) throw new Error(`No OTP email arrived at ${address} in time`);
        await new Promise(r => setTimeout(r, o.pollMs ?? 500));
      }
    },
  };
  return { source, done: async () => { await db.query(`DELETE FROM inbox_addresses WHERE address = $1`, [address]); } };
}

/** The public SMTP receiver (point the inbox domain's MX record at it). */
export class InboxSmtpServer {
  private server: SMTPServer;
  private re: RegExp;
  constructor(private db: Db, o: { domain: string; tls?: { key: Buffer; cert: Buffer } }) {
    this.re = addressRe(o.domain.toLowerCase());
    this.server = new SMTPServer({
      authOptional: true, disabledCommands: o.tls ? ['AUTH'] : ['AUTH', 'STARTTLS'], logger: false,
      size: MAX_BYTES, maxClients: 200, socketTimeout: 30_000, closeTimeout: 5_000,
      ...(o.tls ? { key: o.tls.key, cert: o.tls.cert } : {}),
      onRcptTo: (addr, session, cb) => {
        const a = addr.address.toLowerCase();
        const reject = (code: number, msg: string) => { const e: any = new Error(msg); e.responseCode = code; cb(e); };
        if ((session.envelope.rcptTo?.length ?? 0) >= 5) return reject(452, 'Too many recipients');
        if (!this.re.test(a)) return reject(550, 'No such mailbox');
        this.db.query(`SELECT 1 FROM inbox_addresses WHERE address = $1 AND expires_at > now()`, [a])
          .then(r => r.rows[0] ? cb() : reject(550, 'No such mailbox'), () => reject(451, 'Try again later'));
      },
      onData: (stream, session, cb) => {
        simpleParser(stream, { skipImageLinks: true, skipTextToHtml: true }).then(async p => {
          if ((stream as any).sizeExceeded) { const e: any = new Error('Message too large'); e.responseCode = 552; return cb(e); }
          const body = (p.text || String(p.html || '').replace(/<[^>]*>/g, ' ')).slice(0, MAX_BODY);
          for (const r of session.envelope.rcptTo ?? []) {
            await this.db.query(`INSERT INTO inbox_messages (address, from_addr, subject, body)
              SELECT $1, $2, $3, $4 WHERE (SELECT count(*) FROM inbox_messages WHERE address = $1) < $5 AND EXISTS (SELECT 1 FROM inbox_addresses WHERE address = $1)`,
              [r.address.toLowerCase(), (p.from?.text ?? '').slice(0, 1000), (p.subject ?? '').slice(0, 1000), body, MAX_PER_ADDRESS]);
          }
          cb();
        }).catch(() => { const e: any = new Error('Could not process message'); e.responseCode = 451; cb(e); });
      },
    });
    this.server.on('error', e => console.error('[testpilot] SMTP error (contained):', e.message));
  }
  listen(port: number, host = '0.0.0.0') {
    return new Promise<void>((res, rej) => { this.server.once('error', rej); this.server.listen(port, host, () => { this.server.off('error', rej); res(); }); });
  }
  close() { return new Promise<void>(r => this.server.close(() => r())); }
}

/** Deletes expired addresses (and their mail) left by runs that never cleaned up. */
export async function pruneInbox(db: Db) { return (await db.query(`DELETE FROM inbox_addresses WHERE expires_at < now()`)).rowCount ?? 0; }
