import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCertificate, CertificateError } from './certificate';

let dir: string;
let cert: string;
let key: string;
let otherKey: string;
let expired: { cert: string; key: string };

function make(days: number, san: string): { cert: string; key: string } {
  const k = join(dir, `k${Math.random()}.pem`);
  const c = join(dir, `c${Math.random()}.pem`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      k,
      '-out',
      c,
      '-days',
      String(days),
      '-subj',
      '/CN=desk.example.com',
      '-addext',
      `subjectAltName=${san}`,
    ],
    { stdio: 'ignore' },
  );
  return { cert: readFileSync(c, 'utf8'), key: readFileSync(k, 'utf8') };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sm-cert-'));
  ({ cert, key } = make(30, 'DNS:desk.example.com,DNS:*.example.com'));
  otherKey = make(30, 'DNS:desk.example.com').key;
  // A certificate that is valid for one day, checked as if it were 3 days later.
  expired = make(1, 'DNS:desk.example.com');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('uploaded certificates', () => {
  it('accepts a matching certificate and key that cover the addresses', () => {
    const info = checkCertificate(cert, key, ['desk.example.com', 'help.example.com']);
    expect(info.names).toEqual(['desk.example.com', '*.example.com']);
    expect(info.validTo).toMatch(/^\d{4}-/);
  });

  it('refuses a key that does not belong to the certificate', () => {
    expect(() => checkCertificate(cert, otherKey, [])).toThrow(/does not belong/);
  });

  it('refuses a certificate that does not cover an address', () => {
    expect(() => checkCertificate(cert, key, ['desk.other.org'])).toThrow(/desk\.other\.org/);
  });

  it('refuses expired certificates', () => {
    const later = new Date(Date.now() + 3 * 86_400_000);
    expect(() => checkCertificate(expired.cert, expired.key, [], later)).toThrow(/expired/);
  });

  it('refuses things that are not certificates or keys', () => {
    expect(() => checkCertificate('hello', key, [])).toThrow(CertificateError);
    expect(() => checkCertificate(cert, 'nope', [])).toThrow(/private key/);
    expect(() =>
      checkCertificate(
        cert,
        '-----BEGIN ENCRYPTED PRIVATE KEY-----\nx\n-----END ENCRYPTED PRIVATE KEY-----',
        [],
      ),
    ).toThrow(/password/);
  });
});
