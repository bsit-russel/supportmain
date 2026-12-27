import { describe, expect, it } from 'vitest';
import { entryTimes, formatMinutes, today } from './time';

describe('typed time entries', () => {
  it('reads a normal entry on one day', () => {
    const t = entryTimes({ date: '2026-12-01', start: '08:00', end: '09:30' })!;
    expect(t.overnight).toBe(false);
    expect((t.endedAt.getTime() - t.startedAt.getTime()) / 60000).toBe(90);
  });

  it('treats an end before the start as the next day, so overnight work is one entry', () => {
    const t = entryTimes({ date: '2026-12-04', start: '22:00', end: '02:00' })!;
    expect(t.overnight).toBe(true);
    expect((t.endedAt.getTime() - t.startedAt.getTime()) / 60000).toBe(240);
    expect(t.endedAt.getDate()).toBe(5);
    // Across the end of a month and a year too.
    const y = entryTimes({ date: '2026-12-31', start: '23:00', end: '01:00' })!;
    expect(y.endedAt.getFullYear()).toBe(2027);
  });

  it('waits until everything is filled in', () => {
    expect(entryTimes({ date: '', start: '08:00', end: '09:00' })).toBeNull();
    expect(entryTimes({ date: '2026-12-01', start: '8', end: '09:00' })).toBeNull();
  });

  it('writes durations plainly', () => {
    expect(formatMinutes(45)).toBe('45 min');
    expect(formatMinutes(90)).toBe('1 h 30 min');
    expect(formatMinutes(240)).toBe('4 h');
  });

  it("gives today's date on this device", () => {
    expect(today(new Date(2026, 11, 3, 23, 59))).toBe('2026-12-03');
  });
});

describe('entryTimes with a time typed without a leading zero', () => {
  it('accepts 8:15 like 08:15', () => {
    const a = entryTimes({ date: '2026-12-19', start: '8:15', end: ' 9:00' });
    const b = entryTimes({ date: '2026-12-19', start: '08:15', end: '09:00' });
    expect(a?.startedAt.getTime()).toBe(b?.startedAt.getTime());
    expect(a?.endedAt.getTime()).toBe(b?.endedAt.getTime());
  });
});
