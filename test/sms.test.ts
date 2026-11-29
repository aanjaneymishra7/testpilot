import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SmsOtpSource, TwilioProvider, WebhookSmsProvider } from '../src/otp/sms.js';

test('webhook provider: waits for SMS and extracts OTP, matching on last 10 digits', async () => {
  const p = new WebhookSmsProvider('+919876543210');
  const src = new SmsOtpSource(p, 50);
  const since = Date.now();
  setTimeout(() => p.push({ to: '9876543210', from: 'VM-ACMEOT', body: '482211 is your Acme login OTP. Valid 10 min.' }), 120);
  assert.equal(await src.waitForOtp('+91 98765 43210', { since, timeoutMs: 2000 }), '482211');
});

test('webhook provider: ignores other numbers and old messages', async () => {
  const p = new WebhookSmsProvider('+919876543210');
  p.push({ to: '+919876543210', from: 'X', body: 'OTP 111111', receivedAt: Date.now() - 120000 });
  p.push({ to: '+919999999999', from: 'X', body: 'OTP 222222' });
  await assert.rejects(new SmsOtpSource(p, 20).waitForOtp('+919876543210', { since: Date.now() - 1000, timeoutMs: 200 }), /No SMS OTP/);
});

test('twilio provider: parses Messages API, inbound only, sends basic auth', async () => {
  let auth = '';
  const fakeFetch = (async (_url: string, init: any) => {
    auth = init.headers.authorization;
    return new Response(JSON.stringify({ messages: [
      { to: '+15550001111', from: '+1555', body: 'Your code is 909090', date_created: new Date().toUTCString(), direction: 'inbound' },
      { to: '+15550001111', from: '+1555', body: 'outbound 123456', date_created: new Date().toUTCString(), direction: 'outbound-api' },
    ] }));
  }) as unknown as typeof fetch;
  const src = new SmsOtpSource(new TwilioProvider('AC1', 'tok', '+15550001111', fakeFetch), 20);
  assert.equal(await src.waitForOtp('+15550001111', { since: Date.now() - 5000, timeoutMs: 1000 }), '909090');
  assert.equal(auth, 'Basic ' + Buffer.from('AC1:tok').toString('base64'));
});
