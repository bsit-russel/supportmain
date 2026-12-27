import { describe, expect, it } from 'vitest';
import { formatRemaining, nextAlarm } from './quick-time';

describe('formatRemaining', () => {
  it('shows minutes and seconds, and hours from an hour up', () => {
    expect(formatRemaining(0)).toBe('0:00');
    expect(formatRemaining(59_001)).toBe('1:00');
    expect(formatRemaining(5 * 60_000)).toBe('5:00');
    expect(formatRemaining(3_725_000)).toBe('1:02:05');
  });
  it('is never negative', () => {
    expect(formatRemaining(-5000)).toBe('0:00');
  });
});

describe('nextAlarm', () => {
  const now = new Date(2026, 11, 23, 14, 30, 20);
  it('picks today when the time is still ahead', () => {
    expect(nextAlarm(now, '15:00')).toEqual(new Date(2026, 11, 23, 15, 0));
  });
  it('picks tomorrow when the time has passed, and for this very minute', () => {
    expect(nextAlarm(now, '09:00')).toEqual(new Date(2026, 11, 24, 9, 0));
    expect(nextAlarm(now, '14:30')).toEqual(new Date(2026, 11, 24, 14, 30));
  });
  it('refuses text that is not a time', () => {
    expect(nextAlarm(now, '')).toBeNull();
    expect(nextAlarm(now, '25:00')).toBeNull();
    expect(nextAlarm(now, '9:5')).toBeNull();
  });
});
