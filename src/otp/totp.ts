import { createHmac } from 'node:crypto';

/** RFC 4648 base32 decode (authenticator secrets). */
export function base32Decode(s: string): Buffer {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    const i = alpha.indexOf(ch);
    if (i < 0) throw new Error(`Invalid base32 char: ${ch}`);
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function hotp(key: Buffer, counter: number, digits = 6, algo: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, key).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const code = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return (code % 10 ** digits).toString().padStart(digits, '0');
}

/** TOTP (RFC 6238). `secret` is base32 as shown in authenticator setup / otpauth:// URIs. */
export function totp(secret: string | Buffer, opts: { time?: number; step?: number; digits?: number; algo?: 'sha1' | 'sha256' | 'sha512' } = {}): string {
  const key = typeof secret === 'string' ? base32Decode(secret) : secret;
  const t = Math.floor((opts.time ?? Date.now()) / 1000 / (opts.step ?? 30));
  return hotp(key, t, opts.digits ?? 6, opts.algo ?? 'sha1');
}

/** Parses otpauth://totp/Label?secret=...&digits=6&period=30 */
export function parseOtpAuthUri(uri: string) {
  const u = new URL(uri);
  return {
    secret: u.searchParams.get('secret') ?? '',
    digits: Number(u.searchParams.get('digits') ?? 6),
    step: Number(u.searchParams.get('period') ?? 30),
    algo: (u.searchParams.get('algorithm') ?? 'SHA1').toLowerCase() as 'sha1' | 'sha256' | 'sha512',
  };
}
