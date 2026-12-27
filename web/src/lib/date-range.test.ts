import { describe, expect, it } from 'vitest';
import { decimalHours, monthRange } from './date-range';

describe('monthRange', () => {
  it('gives this month and last month, across a year change', () => {
    const now = new Date(2026, 0, 15);
    expect(monthRange(0, now)).toEqual({ from: '2026-01-01', to: '2026-01-31' });
    expect(monthRange(-1, now)).toEqual({ from: '2025-12-01', to: '2025-12-31' });
  });
  it('knows February in a leap year', () => {
    expect(monthRange(0, new Date(2028, 1, 10))).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });
});

describe('decimalHours', () => {
  it('shows two decimals', () => {
    expect(decimalHours(90)).toBe('1.50');
    expect(decimalHours(10)).toBe('0.17');
  });
});
