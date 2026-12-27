import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import type { PoolClient } from 'pg';

/**
 * Multi-factor authentication with authenticator-app codes (TOTP: 6 digits, a new one every
 * 30 seconds, as in Microsoft Authenticator or Google Authenticator), plus single-use
 * recovery codes for a lost phone.
 */

const ISSUER = 'SupportMain';
const PERIOD = 30;
/** Accept the code before and after the current one too, for clocks a little out of step. */
const WINDOW = 1;
export const RECOVERY_CODE_COUNT = 10;

// --- Encryption of the secret at rest (AES-256-GCM) ---

/** Encrypts an authenticator secret for the database. */
export function encryptSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

export function decryptSecret(stored: string, key: Buffer): string {
  const [version, iv, tag, data] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unreadable authenticator secret');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

// --- Authenticator codes ---

function totp(secret: string, email: string, organisationName?: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    // The organisation's name tells entries apart in the authenticator app,
    // for example "SupportMain (Byte Size IT)".
    issuer: organisationName ? `${ISSUER} (${organisationName.replace(/:/g, '')})` : ISSUER,
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD,
    secret: OTPAuth.Secret.fromBase32(secret),
  });
}

/** A new random secret (base32) and the otpauth:// address an authenticator app scans. */
export function newTotpSecret(
  email: string,
  organisationName?: string,
): { secret: string; uri: string } {
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  return { secret, uri: totp(secret, email, organisationName).toString() };
}

/**
 * Checks a 6-digit code. Returns the 30-second step it belongs to, or null. A code whose
 * step is not later than lastStep was already used (or is older) and is refused.
 */
export function checkTotp(
  secret: string,
  email: string,
  code: string,
  lastStep: number | null,
  now = Date.now(),
): number | null {
  const digits = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(digits)) return null;
  const delta = totp(secret, email).validate({ token: digits, window: WINDOW, timestamp: now });
  if (delta === null) return null;
  const step = Math.floor(now / 1000 / PERIOD) + delta;
  if (lastStep !== null && step <= lastStep) return null;
  return step;
}

// --- Recovery codes ---

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I

function normaliseRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normaliseRecoveryCode(code)).digest('hex');
}

export function looksLikeRecoveryCode(code: string): boolean {
  return normaliseRecoveryCode(code).length === 10;
}

/** Ten new codes like "K7M2Q-9XWPA", replacing any earlier ones. Returns them once, to show. */
export async function replaceRecoveryCodes(
  client: PoolClient,
  organisationId: string,
  userId: string,
): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const chars = Array.from(
      { length: 10 },
      () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)],
    );
    return `${chars.slice(0, 5).join('')}-${chars.slice(5).join('')}`;
  });
  await client.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
  for (const code of codes) {
    await client.query(
      'INSERT INTO recovery_codes (organisation_id, user_id, code_hash) VALUES ($1, $2, $3)',
      [organisationId, userId, hashRecoveryCode(code)],
    );
  }
  return codes;
}

/** Uses up a recovery code. Returns true when it was valid and unused. */
export async function useRecoveryCode(
  client: PoolClient,
  userId: string,
  code: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE recovery_codes SET used_at = now()
     WHERE id = (SELECT id FROM recovery_codes
                 WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
                 LIMIT 1 FOR UPDATE)`,
    [userId, hashRecoveryCode(code)],
  );
  return Boolean(rowCount);
}
