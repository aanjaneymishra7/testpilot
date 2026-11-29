import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { TestInbox } from '../src/otp/inbox.js';

const inbox = new TestInbox();
const tx = nodemailer.createTransport({ host: '127.0.0.1', port: 2526, secure: false, ignoreTLS: true });
before(() => inbox.listen(2526));
after(() => { tx.close(); return inbox.close(); });

test('receives email and extracts OTP', async () => {
  const to = inbox.newAddress();
  const since = Date.now();
  setTimeout(() => tx.sendMail({ from: 'no-reply@app.io', to, subject: 'Verify your email', text: 'Your OTP is 551234' }), 100);
  assert.equal(await inbox.waitForOtp(to, { since, timeoutMs: 5000 }), '551234');
});

test('only returns mail for the right recipient and newest after `since`', async () => {
  const a = inbox.newAddress(), b = inbox.newAddress();
  await tx.sendMail({ from: 'x@app.io', to: a, subject: 'Code', text: 'code 111111' });
  await tx.sendMail({ from: 'x@app.io', to: b, subject: 'Code', text: 'code 222222' });
  const since = Date.now();
  await tx.sendMail({ from: 'x@app.io', to: a, subject: 'Code', text: 'code 333333' });
  assert.equal(await inbox.waitForOtp(a, { since, timeoutMs: 3000 }), '333333');
  assert.equal(await inbox.waitForOtp(b, { timeoutMs: 3000 }), '222222');
});

test('magic link from HTML email', async () => {
  const to = inbox.newAddress();
  await tx.sendMail({ from: 'x@app.io', to, subject: 'Sign in', html: '<a href="https://app.io/auth/magic?token=xyz">Sign in</a>' });
  assert.equal(await inbox.waitForLink(to, { timeoutMs: 3000 }), 'https://app.io/auth/magic?token=xyz');
});

test('times out cleanly when no mail', async () => {
  await assert.rejects(inbox.waitForOtp(inbox.newAddress(), { timeoutMs: 300 }), /No email/);
});

test('rejects mail for other domains (not a mail sink for the world)', async () => {
  await assert.rejects(tx.sendMail({ from: 'x@y.z', to: 'victim@gmail.com', subject: 'hi', text: 'x' }), /550|not accepted/i);
});
test('rejects oversized messages', async () => {
  await assert.rejects(tx.sendMail({ from: 'x@y.z', to: inbox.newAddress(), subject: 'big', text: 'A'.repeat(2 * 1024 * 1024) }), /552|size|large/i);
});
test('sender filter ignores spoofed codes from other senders', async () => {
  const to = inbox.newAddress(); const since = Date.now();
  await tx.sendMail({ from: 'attacker@evil.io', to, subject: 'Your code', text: 'Your OTP is 000000' });
  await tx.sendMail({ from: 'no-reply@myapp.com', to, subject: 'Your code', text: 'Your OTP is 482913' });
  await tx.sendMail({ from: 'attacker@evil.io', to, subject: 'Your code', text: 'Your OTP is 111111' });
  assert.equal(await inbox.waitForOtp(to, { since, timeoutMs: 2000, from: /no-reply@myapp\.com/i }), '482913');
});
test('refuses to listen on a public interface without SMTP_ALLOW_REMOTE', async () => {
  await assert.rejects(new TestInbox().listen(2599, '0.0.0.0'), /Refusing to expose/);
});
test('memory bounded: keeps only the newest maxMessages', async () => {
  const small = new TestInbox('testpilot.local', { maxMessageBytes: 1024 * 1024, maxMessages: 3, ttlMs: 60_000 });
  await small.listen(2598);
  const t2 = nodemailer.createTransport({ host: '127.0.0.1', port: 2598, secure: false, ignoreTLS: true });
  for (let i = 0; i < 6; i++) await t2.sendMail({ from: 'a@b.c', to: small.newAddress(), subject: 's', text: 'code 12345' + i });
  assert.equal(small.all().length, 3);
  t2.close(); await small.close();
});
