// Look-alike characters (0/O, 1/l/I) are left out, in case someone ever has to type it.
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SPECIAL = '!@#$%^&*-_=+?';
const ALL = UPPER + LOWER + DIGITS + SPECIAL;

/** An unbiased random whole number from 0 up to (not including) max, from the browser's secure source. */
function randomBelow(max: number): number {
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    if (buffer[0]! < limit) return buffer[0]! % max;
  }
}

const pick = (set: string) => set[randomBelow(set.length)]!;

/**
 * A random password of the given length (at least 16) with at least two upper-case letters,
 * two lower-case letters, two numbers and two special characters, in random order.
 */
export function generatePassword(length = 20): string {
  const size = Math.max(16, length);
  const chars = [UPPER, UPPER, LOWER, LOWER, DIGITS, DIGITS, SPECIAL, SPECIAL].map(pick);
  while (chars.length < size) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

export const PASSWORD_SETS = { UPPER, LOWER, DIGITS, SPECIAL };
