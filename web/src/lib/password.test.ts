import { describe, expect, it } from 'vitest';
import { PASSWORD_SETS, generatePassword } from './password';

const count = (text: string, set: string) => [...text].filter((c) => set.includes(c)).length;

describe('generatePassword', () => {
  it('is at least 16 characters with two of each kind, and differs every time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const password = generatePassword();
      expect(password.length).toBeGreaterThanOrEqual(16);
      expect(count(password, PASSWORD_SETS.UPPER)).toBeGreaterThanOrEqual(2);
      expect(count(password, PASSWORD_SETS.LOWER)).toBeGreaterThanOrEqual(2);
      expect(count(password, PASSWORD_SETS.DIGITS)).toBeGreaterThanOrEqual(2);
      expect(count(password, PASSWORD_SETS.SPECIAL)).toBeGreaterThanOrEqual(2);
      seen.add(password);
    }
    expect(seen.size).toBe(500);
  });

  it('never goes below 16 characters', () => {
    expect(generatePassword(8)).toHaveLength(16);
  });
});
