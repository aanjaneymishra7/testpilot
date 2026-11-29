import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractOtp, extractLink } from '../src/otp/extract.js';
import { totp, hotp, parseOtpAuthUri } from '../src/otp/totp.js';

test('extractOtp: keyword after', () => assert.equal(extractOtp('Your OTP is 482913. Valid for 5 minutes.'), '482913'));
test('extractOtp: keyword before', () => assert.equal(extractOtp('482913 is your verification code for Acme'), '482913'));
test('extractOtp: spaced code', () => assert.equal(extractOtp('Login code: 482 913'), '482913'));
test('extractOtp: ignores year and price', () => assert.equal(extractOtp('© 2026 Acme. Order ₹1499 confirmed. Code 7731'), '7731'));
test('extractOtp: html email', () => assert.equal(extractOtp('<p>Hi,</p><p>Use <b>918273</b> to verify your account</p>'), '918273'));
test('extractOtp: indian bank style SMS', () => assert.equal(extractOtp('123456 is OTP for txn of INR 2,500.00 at AMAZON. Do not share. -HDFC'), '123456'));
test('extractOtp: fixed length', () => assert.equal(extractOtp('ref 99 code 1234 then 654321', { length: 6 }), '654321'));
test('extractOtp: none', () => assert.equal(extractOtp('Welcome to Acme!'), null));
test('extractLink: magic link', () =>
  assert.equal(extractLink('<a href="https://x.io/help">help</a> <a href="https://x.io/auth/magic?token=abc&amp;u=1">Log in</a>'), 'https://x.io/auth/magic?token=abc&u=1'));

// RFC 6238 Appendix B test vectors (SHA1, 8 digits, secret "12345678901234567890")
const rfcKey = Buffer.from('12345678901234567890');
for (const [t, code] of [[59, '94287082'], [1111111109, '07081804'], [1234567890, '89005924'], [20000000000, '65353130']] as const) {
  test(`totp RFC vector t=${t}`, () => assert.equal(totp(rfcKey, { time: t * 1000, digits: 8 }), code));
}
test('hotp RFC 4226 vector', () => assert.equal(hotp(rfcKey, 1), '287082'));
test('totp base32 secret = same as raw', () =>
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { time: 59000, digits: 8 }), '94287082'));
test('parseOtpAuthUri', () => assert.deepEqual(parseOtpAuthUri('otpauth://totp/Acme:a@b.c?secret=JBSWY3DPEHPK3PXP&digits=6&period=30'),
  { secret: 'JBSWY3DPEHPK3PXP', digits: 6, step: 30, algo: 'sha1' }));

test('extractOtp: alphanumeric codes', () => {
  assert.equal(extractOtp('Your verification code is A1B2C3'), 'A1B2C3');
  assert.equal(extractOtp('Use code x7k9q2 to sign in'), 'x7k9q2');
  assert.equal(extractOtp('Your code expires soon. Code: 4F7K2Q'), '4F7K2Q');
});
test('extractOtp: spaced pairs', () => { assert.equal(extractOtp('OTP: 12 34 56'), '123456'); assert.equal(extractOtp('code 12-34-56-78'), '12345678'); });
test('extractOtp: words are never codes', () => assert.equal(extractOtp('Your code is ready, sign in now'), null));
