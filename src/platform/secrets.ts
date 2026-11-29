/**
 * Test credentials (login password, TOTP secret) for queued/running runs are stored encrypted (AES-256-GCM) with
 * TP_SECRET_KEY, bound to the run id (AAD), so a ciphertext copied onto another run won't decrypt. They are wiped
 * when the run ends (enforced by a database CHECK).
 */
import { createCipheriv, createDecipheriv, randomBytes, createHmac } from 'node:crypto';

export class SecretBox {
  private key: Buffer;
  constructor(keyMaterial = process.env.TP_SECRET_KEY) {
    const k = keyMaterial ? Buffer.from(keyMaterial, /^[0-9a-f]{64}$/i.test(keyMaterial) ? 'hex' : 'base64') : Buffer.alloc(0);
    if (k.length !== 32) throw new Error('TP_SECRET_KEY must be 32 random bytes (generate: openssl rand -hex 32)');
    this.key = k;
  }
  /** Phase 15: HMAC for signed public links (a subkey derived from the secret key, never the key itself). */
  mac(data: string): string { return createHmac('sha256', createHmac('sha256', this.key).update('testpilot-link-v1').digest()).update(data).digest('base64url'); }
  seal(runId: string, data: object): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv); c.setAAD(Buffer.from(runId));
    const ct = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }
  open<T = any>(runId: string, blob: Buffer): T {
    const d = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12)); d.setAAD(Buffer.from(runId)); d.setAuthTag(blob.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8'));
  }
}
