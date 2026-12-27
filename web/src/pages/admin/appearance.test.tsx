import { describe, expect, it } from 'vitest';
import { hexDigits } from './appearance';

describe('hexDigits', () => {
  it('accepts a code with or without #, and ignores stray characters', () => {
    expect(hexDigits('0d9488')).toBe('0d9488');
    expect(hexDigits('#0D9488')).toBe('0d9488');
    expect(hexDigits('##0d9488 ')).toBe('0d9488');
    expect(hexDigits('#0d9488ff')).toBe('0d9488');
  });
});
