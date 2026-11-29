import { extractOtp } from './extract.js';
import type { OtpSource } from './inbox.js';

export interface Sms { to: string; from: string; body: string; receivedAt: number; }

/** Anything that can list inbound SMS for a number. */
export interface SmsProvider { name: string; number: string; fetchInbound(since: number): Promise<Sms[]>; }

/** Polls an SMS provider until an OTP arrives. */
export class SmsOtpSource implements OtpSource {
  constructor(private provider: SmsProvider, private pollMs = 2000) {}
  newAddress() { return this.provider.number; }
  async waitForOtp(to: string, opts: { since?: number; timeoutMs?: number; length?: number; from?: RegExp } = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 60000);
    const since = opts.since ?? Date.now() - 60000;
    while (Date.now() < deadline) {
      const msgs = (await this.provider.fetchInbound(since)).filter(m => m.to.replace(/\D/g, '').endsWith(to.replace(/\D/g, '').slice(-10)) && (!opts.from || opts.from.test(m.from)));
      for (const m of msgs.sort((a, b) => b.receivedAt - a.receivedAt)) {
        const code = extractOtp(m.body, { length: opts.length });
        if (code) return code;
      }
      await new Promise(r => setTimeout(r, this.pollMs));
    }
    throw new Error(`No SMS OTP to ${to} via ${this.provider.name} within timeout`);
  }
}

/** Twilio: rent a number, inbound SMS are listed via the Messages API. */
export class TwilioProvider implements SmsProvider {
  name = 'twilio';
  constructor(private sid: string, private token: string, public number: string, private fetchImpl: typeof fetch = fetch) {}
  async fetchInbound(since: number): Promise<Sms[]> {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Messages.json?To=${encodeURIComponent(this.number)}&PageSize=20`;
    const res = await this.fetchImpl(url, { headers: { authorization: 'Basic ' + Buffer.from(`${this.sid}:${this.token}`).toString('base64') } });
    if (!res.ok) throw new Error(`Twilio ${res.status}`);
    const data = await res.json() as { messages: Array<{ to: string; from: string; body: string; date_created: string; direction: string }> };
    return data.messages.filter(m => m.direction === 'inbound')
      .map(m => ({ to: m.to, from: m.from, body: m.body, receivedAt: Date.parse(m.date_created) }))
      .filter(m => m.receivedAt >= since - 1000); // Twilio dates have 1s precision
  }
}

/**
 * Webhook-based provider (MSG91, Exotel, Plivo, any SIM-gateway app): the provider POSTs inbound SMS
 * to our server; we call `push()` from that webhook route.
 */
export class WebhookSmsProvider implements SmsProvider {
  name = 'webhook';
  private msgs: Sms[] = [];
  constructor(public number: string) {}
  push(m: Omit<Sms, 'receivedAt'> & { receivedAt?: number }) { this.msgs.push({ ...m, receivedAt: m.receivedAt ?? Date.now() }); }
  async fetchInbound(since: number) { return this.msgs.filter(m => m.receivedAt >= since); }
}
