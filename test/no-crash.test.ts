/**
 * Robustness: every function that handles UNTRUSTED input (URLs, IPs, headers, bodies, labels, emails/SMS) must never throw,
 * whatever it is fed. Deterministic pseudo-random fuzzing (same inputs every run).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { urlLooksDangerous, linkIsDangerous, isDangerous, isReadOnlyAction, safeModeVerdict, untrustedLabel } from '../src/engine/safety.js';
import { redactUrl, redactBody, scrubPatterns, shapeOf, evidenceSnippet, redactHeaders } from '../src/engine/redact.js';
import { blockedIpReason, metadataReason, sameOrigin, isAppUrl, originMatches, isPrivateTarget, assertUrlAllowed } from '../src/net/guard.js';
import { extractOtp, extractLink } from '../src/otp/extract.js';
import { verifySucceeded } from '../src/otp/security.js';
import { md } from '../src/engine/report.js';
import { globMatch, urlMatches, parseKnowledge } from '../src/engine/knowledge.js';

let seed = 1337;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
const PIECES = ['%', '%zz', '%E0%A4%A', '%00', '\u0000', '\uD800', ' ', '😀', 'नमस्ते', '[', ']', '::', ':', '@', '#', '?', '&', '=', '..', '/', '\\', ' ', '\n', '\r\n',
  'http://', 'https://', 'ws://', 'file:', 'javascript:', 'data:', '[::1]', '[fe80::1%eth0]', '169.254.169.254', '0x7f.1', '2130706433', 'a'.repeat(300),
  'eyJhbGciOiJIUzI1NiJ9.e30.x', 'Bearer x', '{', '}', '"', "'", '<script>', '_method=DELETE', 'delete', '-1', 'NaN', '999999999999999999999', '\t', 'ﬀ'];
const junk = () => Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => pick(PIECES)).join('');
const N = 2500;

test('URL/IP/header handling never throws on garbage', async () => {
  for (let i = 0; i < N; i++) {
    const s = junk(), u = pick(['http://a.io/', 'https://', '', 'http://']) + s;
    assert.doesNotThrow(() => { urlLooksDangerous(u, { 'x-method': s }); linkIsDangerous(u, s); safeModeVerdict(pick(['GET', 'post', s]), u, { upgrade: s }); }, u);
    assert.doesNotThrow(() => { redactUrl(u); scrubPatterns(s + ' ' + u); md(s); }, u);
    assert.doesNotThrow(() => { blockedIpReason(s); metadataReason(s); sameOrigin(u, s); isAppUrl(u, s, [s]); originMatches(u, s); }, u);
    assert.doesNotThrow(() => { globMatch(s, u); urlMatches(s, u); }, u);
  }
  for (let i = 0; i < 300; i++) {
    const u = 'http://' + junk();
    assert.equal(typeof await isPrivateTarget(u, { lookupFn: async () => { throw new Error('x'); } }), 'boolean');
    await assertUrlAllowed(u, { lookupFn: async () => { throw new Error('x'); } }).catch(e => assert.ok(e instanceof Error));
  }
});

test('body / text / label handling never throws on garbage', () => {
  for (let i = 0; i < N; i++) {
    const s = junk();
    assert.doesNotThrow(() => { redactBody(s); redactBody('a=' + s + '&' + s + '=b'); shapeOf(s); shapeOf('{"' + s + '":' + JSON.stringify(s) + '}'); evidenceSnippet(s, [s]); redactHeaders({ [s]: s }); }, s);
    assert.doesNotThrow(() => { extractOtp(s); extractOtp('Your OTP is ' + s); extractLink(s); verifySucceeded(200, s, s); }, s);
    assert.doesNotThrow(() => { isDangerous({ label: s, allText: s, title: s, tag: 'button' }); isReadOnlyAction({ label: s, tag: 'button', formMethod: s }); untrustedLabel(s); }, s);
    assert.doesNotThrow(() => parseKnowledge('---\n' + s + ': ' + s + '\nurl: ' + s + '\n---\n' + s), s);
  }
});
