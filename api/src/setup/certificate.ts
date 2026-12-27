import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';

export interface CertificateInfo {
  subject: string;
  names: string[];
  validTo: string;
}

const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export class CertificateError extends Error {}

/**
 * Checks an uploaded certificate (a PEM chain, leaf first) and its private key: both must be
 * readable, the key must belong to the certificate, it must not have expired, and it must
 * cover `hosts`. An encrypted key is refused (the proxy has no way to ask for its password).
 */
export function checkCertificate(
  certPem: string,
  keyPem: string,
  hosts: string[],
  now: Date = new Date(),
): CertificateInfo {
  const blocks = certPem.match(CERT_BLOCK);
  if (!blocks) throw new CertificateError('That does not look like a PEM certificate.');
  if (blocks.length > 10) throw new CertificateError('That certificate chain is too long.');
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(blocks[0]!);
    for (const block of blocks.slice(1)) new X509Certificate(block);
  } catch {
    throw new CertificateError('The certificate could not be read.');
  }
  if (/ENCRYPTED/.test(keyPem)) {
    throw new CertificateError(
      'The private key is protected by a password. Remove the password first (openssl rsa -in key.pem -out key-open.pem).',
    );
  }
  let privateKey;
  try {
    privateKey = createPrivateKey(keyPem);
  } catch {
    throw new CertificateError('The private key could not be read.');
  }
  const same = createPublicKey(privateKey)
    .export({ type: 'spki', format: 'der' })
    .equals(leaf.publicKey.export({ type: 'spki', format: 'der' }));
  if (!same) throw new CertificateError('The private key does not belong to this certificate.');
  if (new Date(leaf.validTo) < now) throw new CertificateError('This certificate has expired.');
  if (new Date(leaf.validFrom) > now) {
    throw new CertificateError('This certificate is not valid yet.');
  }
  const missing = hosts.filter((host) => !leaf.checkHost(host));
  if (missing.length > 0) {
    throw new CertificateError(
      `This certificate does not cover ${missing.join(', ')}. Use a certificate that lists every address (or a wildcard).`,
    );
  }
  const names = (leaf.subjectAltName ?? '')
    .split(',')
    .map((n) => n.trim().replace(/^DNS:/, ''))
    .filter(Boolean);
  return {
    subject: leaf.subject.replace(/\n/g, ', '),
    names,
    validTo: new Date(leaf.validTo).toISOString(),
  };
}
