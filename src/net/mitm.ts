import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { webcrypto, createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import tls from 'node:tls';

x509.cryptoProvider.set(webcrypto as any);
const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const;

/**
 * Per-run TLS interception keys, so the egress proxy can read HTTPS (method, URL, headers) from EVERY browser
 * channel (workers, redirects, scripts, fonts, WebSockets...).
 *  - One CA and one leaf key per run, generated in memory, never written to disk, gone when the run ends.
 *  - Chrome trusts ONLY this run's leaf key, via --ignore-certificate-errors-spki-list (no system trust store change,
 *    no global "ignore certificate errors"). Any other certificate is still rejected by that Chrome.
 *  - Upstream (proxy -> real site) TLS is verified normally by Node.
 */
export async function createRunInterceptor() {
  const now = Date.now();
  const caKeys = await webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as any as CryptoKeyPair;
  const ca = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomBytes(8).toString('hex'), name: `CN=TestPilot run CA ${randomBytes(4).toString('hex')}`,
    notBefore: new Date(now - 3600e3), notAfter: new Date(now + 2 * 86400e3), keys: caKeys, signingAlgorithm: ALG,
    extensions: [new x509.BasicConstraintsExtension(true, 0, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true)],
  });
  const leafKeys = await webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as any as CryptoKeyPair;
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', leafKeys.privateKey as any)).toString('base64');
  const leafKeyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----\n`;
  const spki = createHash('sha256').update(Buffer.from(await webcrypto.subtle.exportKey('spki', leafKeys.publicKey as any))).digest('base64');
  const caPem = ca.toString('pem');
  const cache = new Map<string, Promise<tls.SecureContext>>();

  const contextFor = (host: string): Promise<tls.SecureContext> => {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    if (!cache.has(h)) {
      if (cache.size > 500) cache.clear();
      cache.set(h, x509.X509CertificateGenerator.create({
        serialNumber: randomBytes(8).toString('hex'), subject: `CN=${isIP(h) ? 'ip' : h.slice(0, 60)}`, issuer: ca.subject,
        notBefore: new Date(now - 3600e3), notAfter: new Date(now + 2 * 86400e3),
        signingKey: caKeys.privateKey, publicKey: leafKeys.publicKey, signingAlgorithm: ALG,
        extensions: [
          new x509.SubjectAlternativeNameExtension(isIP(h) ? [{ type: 'ip', value: h }] : [{ type: 'dns', value: h }]),
          new x509.ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1']),
        ],
      }).then(c => tls.createSecureContext({ key: leafKeyPem, cert: c.toString('pem') + '\n' + caPem + '\n' })));
    }
    return cache.get(h)!;
  };

  return {
    /** Chrome flag that makes this one browser trust this run's leaf key (and nothing else extra). */
    chromeArg: `--ignore-certificate-errors-spki-list=${spki}`,
    spki,
    contextFor,
  };
}
