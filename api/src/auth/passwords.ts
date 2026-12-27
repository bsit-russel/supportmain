import { hash, verify } from '@node-rs/argon2';

/**
 * Password hashing with Argon2id, using the library's defaults (19 MiB memory, 2 passes),
 * which match the OWASP recommendation. The parameters are stored inside each hash, so they
 * can be raised later without breaking existing passwords.
 */
export async function hashPassword(password: string): Promise<string> {
  return hash(password);
}

/** A hash of a random password, checked when the email is unknown so both cases take as long. */
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$mt+uxduAQFpqDfiBx87XJw$7QwocuKXemN7ZKXFxcaUy7IzPazw8gT1qatKKMC9Ml4';

/**
 * Checks a password against a stored hash. With no hash (unknown email, or an SSO-only
 * user) it still does the same work and returns false, so response times don't reveal
 * which email addresses exist.
 */
export async function verifyPassword(
  storedHash: string | null | undefined,
  password: string,
): Promise<boolean> {
  try {
    const ok = await verify(storedHash || DUMMY_HASH, password);
    return Boolean(storedHash) && ok;
  } catch {
    return false;
  }
}

export const MIN_PASSWORD_LENGTH = 12;

/** Checks a new password. Returns a message to show, or null when it is acceptable. */
export function passwordProblem(password: string, email?: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > 256) return 'Use at most 256 characters.';
  if (email && password.trim().toLowerCase() === email.trim().toLowerCase()) {
    return 'Don’t use your email address as your password.';
  }
  return null;
}
