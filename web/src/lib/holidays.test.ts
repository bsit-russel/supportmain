import { describe, expect, it } from 'vitest';
import { easterSunday, holidayOn, southAfricanHolidays } from './holidays';

describe('South African public holidays', () => {
  it('works out Easter', () => {
    expect(easterSunday(2026)).toEqual([4, 5]);
    expect(easterSunday(2027)).toEqual([3, 28]);
    expect(easterSunday(2025)).toEqual([4, 20]);
  });

  it('lists 2026, keeping Women’s Day on Monday 10 August as it falls on a Sunday', () => {
    expect(southAfricanHolidays(2026).map((h) => h.date)).toEqual([
      '2026-01-01',
      '2026-03-21',
      '2026-04-03', // Good Friday
      '2026-04-06', // Family Day
      '2026-04-27',
      '2026-05-01',
      '2026-06-16',
      '2026-08-09',
      '2026-08-10', // observed
      '2026-09-24',
      '2026-12-16',
      '2026-12-25',
      '2026-12-26',
    ]);
  });

  it('moves a Sunday Christmas past Day of Goodwill, to Tuesday 27 December (2022)', () => {
    const dates = southAfricanHolidays(2022).map((h) => h.date);
    expect(dates).toContain('2022-12-27');
    expect(holidayOn('2022-12-27')).toBe('Christmas Day (observed)');
  });

  it('looks up a day', () => {
    expect(holidayOn('2026-12-16')).toBe('Day of Reconciliation');
    expect(holidayOn('2026-12-15')).toBeUndefined();
  });
});
