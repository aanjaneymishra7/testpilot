/**
 * Password hashing (scrypt, memory-hard) and one-time tokens.
 * Stored format: scrypt$<logN>$<r>$<p>$<salt b64>$<hash b64>, so cost can be raised later and old hashes still verify.
 */
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { scryptOnPool, HashBusyError } from './hashpool.js';
export { HashBusyError };

const DEFAULT = { logN: 15, r: 8, p: 1 };   // N = 32768: ~32 MB, ~50-100 ms per hash
const KEYLEN = 32;
const MAX_PASSWORD = 200;                    // cap work and request size

/** On dedicated threads (see hashpool.ts), never on the shared libuv pool. May throw HashBusyError when overloaded. */
function scrypt(pw: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  return scryptOnPool(pw.normalize('NFKC'), salt, 2 ** logN, r, p, KEYLEN);
}

export async function hashPassword(pw: string, cost = DEFAULT): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, cost.logN, cost.r, cost.p);
  return `scrypt$${cost.logN}$${cost.r}$${cost.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}

/** Constant-time check. A malformed stored hash simply doesn't match; only HashBusyError (overload) is thrown. */
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  try {
    const m = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(stored);
    if (!m || typeof pw !== 'string' || pw.length > MAX_PASSWORD) return false;
    const [logN, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (logN < 10 || logN > 20 || r < 1 || r > 16 || p < 1 || p > 4) return false;
    const expected = Buffer.from(m[5], 'base64');
    if (expected.length !== KEYLEN) return false;
    return timingSafeEqual(await scrypt(pw, Buffer.from(m[4], 'base64'), logN, r, p), expected);
  } catch (e) { if (e instanceof HashBusyError) throw e; return false; }
}

export const needsRehash = (stored: string, cost = DEFAULT) => !stored.startsWith(`scrypt$${cost.logN}$${cost.r}$${cost.p}$`);

/** A hash of a random password: used to spend the same time on unknown emails as on real ones (no timing enumeration). */
let dummy: Promise<string> | null = null;
export const dummyHash = () => (dummy ??= hashPassword(randomBytes(16).toString('hex')));

const COMMON = new Set(['password', 'password1', 'password123', '1234567890', '12345678910', 'qwertyuiop', 'iloveyou12', 'letmein123', 'welcome123', 'admin12345', 'changeme12', 'testpilot1', 'qwerty1234', '1q2w3e4r5t', 'passw0rd12', 'abc1234567']);
/** Why a new password is not acceptable, or null. */
export function passwordProblem(pw: unknown, email?: string): string | null {
  if (typeof pw !== 'string') return 'Password is required';
  if (pw.length < 10) return 'Use at least 10 characters';
  if (pw.length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters`;
  if (new Set(pw).size < 4) return 'Use more different characters';
  if (COMMON.has(pw.toLowerCase())) return 'This password is too common';
  if (email && pw.toLowerCase().includes(email.split('@')[0].toLowerCase()) && email.split('@')[0].length >= 4) return 'Don\'t use your email in your password';
  return null;
}

/** Random one-time token (sent to the user) + its SHA-256 (stored). */
export function newToken(bytes = 32) {
  const token = randomBytes(bytes).toString('base64url');
  return { token, hash: sha256(token) };
}
export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Lowercased, trimmed email, or null if it isn't a plausible address. ASCII only for now (no IDN lookalikes). */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 3 || e.length > 254) return null;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(e)) return null;
  if (e.startsWith('.') || e.includes('..') || e.split('@')[0].endsWith('.')) return null;
  return e;
}
