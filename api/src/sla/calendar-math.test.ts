import { describe, expect, it } from 'vitest';
import {
  ALWAYS,
  MINUTE,
  WEEKDAYS_8_TO_5,
  addMs,
  elapsedMs,
  isOpenAt,
  weekProblem,
  type SlaCalendar,
} from './calendar-math';

const SA = 'Africa/Johannesburg'; // UTC+2, no daylight saving
const office: SlaCalendar = { timeZone: SA, week: WEEKDAYS_8_TO_5, skipHolidays: true };
const always: SlaCalendar = { timeZone: SA, week: ALWAYS, skipHolidays: false };

/** An instant from South African wall-clock time. */
const sa = (s: string) => Date.parse(`${s}:00+02:00`);
const mins = (ms: number) => ms / MINUTE;

describe('elapsedMs', () => {
  it('counts only opening hours within one day', () => {
    // Thursday 17 Dec 2026: 07:00 to 12:00 counts 08:00 to 12:00.
    expect(mins(elapsedMs(office, sa('2026-12-17T07:00'), sa('2026-12-17T12:00')))).toBe(240);
  });

  it('counts nothing at night', () => {
    expect(elapsedMs(office, sa('2026-12-16T17:00'), sa('2026-12-17T08:00'))).toBe(0);
  });

  it('skips the weekend', () => {
    // Friday 11 Dec 15:00 to Monday 14 Dec 09:00: 2h Friday + 1h Monday.
    expect(mins(elapsedMs(office, sa('2026-12-11T15:00'), sa('2026-12-14T09:00')))).toBe(180);
  });

  it('does not tick outside hours even for a ticket logged at night or on a Sunday', () => {
    expect(elapsedMs(office, sa('2026-12-13T10:00'), sa('2026-12-13T20:00'))).toBe(0);
    expect(mins(elapsedMs(office, sa('2026-12-12T23:00'), sa('2026-12-14T09:00')))).toBe(60);
  });

  it('skips public holidays (Day of Reconciliation, Wednesday 16 Dec 2026)', () => {
    expect(elapsedMs(office, sa('2026-12-16T08:00'), sa('2026-12-16T17:00'))).toBe(0);
    // Tuesday 15 16:00 to Thursday 17 09:00: 1h + 0 + 1h.
    expect(mins(elapsedMs(office, sa('2026-12-15T16:00'), sa('2026-12-17T09:00')))).toBe(120);
  });

  it('counts holidays when told not to skip them', () => {
    const cal = { ...office, skipHolidays: false };
    expect(mins(elapsedMs(cal, sa('2026-12-16T08:00'), sa('2026-12-16T17:00')))).toBe(540);
  });

  it('counts every minute for a 24/7 clock', () => {
    expect(mins(elapsedMs(always, sa('2026-12-12T22:00'), sa('2026-12-13T02:00')))).toBe(240);
    expect(mins(elapsedMs(always, sa('2026-12-01T00:00'), sa('2026-12-02T00:00')))).toBe(1440);
  });

  it('is zero for an empty or backwards span', () => {
    expect(elapsedMs(office, sa('2026-12-16T10:00'), sa('2026-12-16T10:00'))).toBe(0);
    expect(elapsedMs(office, sa('2026-12-16T12:00'), sa('2026-12-16T10:00'))).toBe(0);
  });

  it('works in the local day, not the UTC day', () => {
    // 22:30 UTC on Monday 14th is already Tuesday 00:30 in Johannesburg, a closed hour.
    expect(
      elapsedMs(office, Date.parse('2026-12-14T22:30:00Z'), Date.parse('2026-12-15T05:00:00Z')),
    ).toBe(0);
    // 06:00 UTC = 08:00 local.
    expect(
      mins(
        elapsedMs(office, Date.parse('2026-12-15T06:00:00Z'), Date.parse('2026-12-15T07:30:00Z')),
      ),
    ).toBe(90);
  });

  it('handles split windows by day and a custom Saturday', () => {
    const cal: SlaCalendar = {
      timeZone: SA,
      skipHolidays: false,
      week: [null, [480, 1020], [480, 1020], [480, 1020], [480, 1020], [480, 1020], [480, 780]],
    };
    // Saturday 12 Dec 2026 08:00-13:00 is open.
    expect(mins(elapsedMs(cal, sa('2026-12-12T00:00'), sa('2026-12-13T00:00')))).toBe(300);
  });

  it('is exact over many weeks', () => {
    // 4 weeks starting Monday 1 Feb 2027 (no holidays in that span): 20 working days of 9 h.
    expect(mins(elapsedMs(office, sa('2027-02-01T00:00'), sa('2027-03-01T00:00')))).toBe(20 * 540);
  });
});

describe('addMs', () => {
  it('adds within the day', () => {
    expect(addMs(office, sa('2026-12-15T09:00'), 2 * 60 * MINUTE)).toBe(sa('2026-12-15T11:00'));
  });

  it('carries over to the next morning', () => {
    // Tuesday 16:00 + 2h = Wednesday... 16:00-17:00 then 08:00-09:00 on the 16th is a holiday,
    // so it lands on Thursday 17th 09:00.
    expect(addMs(office, sa('2026-12-15T16:00'), 120 * MINUTE)).toBe(sa('2026-12-17T09:00'));
  });

  it('starts counting at opening time when the ticket arrives out of hours', () => {
    // Sunday 20:00 + 1h = Monday 09:00.
    expect(addMs(office, sa('2026-12-13T20:00'), 60 * MINUTE)).toBe(sa('2026-12-14T09:00'));
    // Saturday morning too.
    expect(addMs(office, sa('2026-12-12T10:00'), 30 * MINUTE)).toBe(sa('2026-12-14T08:30'));
  });

  it('lands exactly on closing time when that is where the time runs out', () => {
    expect(addMs(office, sa('2026-12-15T16:00'), 60 * MINUTE)).toBe(sa('2026-12-15T17:00'));
  });

  it('returns the start when nothing is left to count', () => {
    expect(addMs(office, sa('2026-12-13T20:00'), 0)).toBe(sa('2026-12-13T20:00'));
  });

  it('is the inverse of elapsedMs', () => {
    for (const start of [
      '2026-12-11T14:20',
      '2026-12-12T11:00',
      '2026-12-14T07:30',
      '2026-12-18T16:59',
    ]) {
      for (const m of [1, 45, 540, 541, 2000, 6000]) {
        const end = addMs(office, sa(start), m * MINUTE)!;
        expect(mins(elapsedMs(office, sa(start), end))).toBeCloseTo(m, 6);
      }
    }
  });

  it('runs straight through for 24/7', () => {
    expect(addMs(always, sa('2026-12-12T22:00'), 240 * MINUTE)).toBe(sa('2026-12-13T02:00'));
  });

  it('gives up on a calendar that never opens', () => {
    const never: SlaCalendar = {
      timeZone: SA,
      skipHolidays: false,
      week: [null, null, null, null, null, null, null],
    };
    expect(addMs(never, sa('2026-12-15T09:00'), MINUTE)).toBeNull();
  });
});

describe('time zones', () => {
  it('follows daylight saving where it exists', () => {
    // Europe/London switches clocks on Sunday 28 Mar 2027 (01:00 UTC): Monday 09:00 BST = 08:00 UTC.
    const london: SlaCalendar = {
      timeZone: 'Europe/London',
      week: WEEKDAYS_8_TO_5,
      skipHolidays: false,
    };
    expect(addMs(london, Date.parse('2027-03-26T16:30:00Z'), 60 * MINUTE)).toBe(
      Date.parse('2027-03-29T07:30:00Z'),
    );
    // Same pattern a week earlier is on GMT.
    expect(addMs(london, Date.parse('2027-03-19T16:30:00Z'), 60 * MINUTE)).toBe(
      Date.parse('2027-03-22T08:30:00Z'),
    );
  });
});

describe('isOpenAt', () => {
  it('knows when the office is open', () => {
    expect(isOpenAt(office, sa('2026-12-15T08:00'))).toBe(true);
    expect(isOpenAt(office, sa('2026-12-15T16:59'))).toBe(true);
    expect(isOpenAt(office, sa('2026-12-15T17:00'))).toBe(false);
    expect(isOpenAt(office, sa('2026-12-13T12:00'))).toBe(false);
    expect(isOpenAt(office, sa('2026-12-16T12:00'))).toBe(false); // holiday
  });
});

describe('weekProblem', () => {
  it('accepts the defaults and rejects nonsense', () => {
    expect(weekProblem(WEEKDAYS_8_TO_5)).toBeNull();
    expect(weekProblem(ALWAYS)).toBeNull();
    expect(weekProblem([null, null, null, null, null, null, null])).toMatch(/one day/);
    expect(weekProblem([[600, 500], null, null, null, null, null, null])).toMatch(/start before/);
    expect(weekProblem([[0, 1500], null, null, null, null, null, null])).toMatch(/start before/);
    expect(weekProblem([[0, 60]])).toMatch(/7 days/);
  });
});

describe('editable holidays', () => {
  it('uses the calendar’s own holiday test when it has one', () => {
    // Thursday 17 Dec 2026 is declared a holiday; Friday 25 Dec (Christmas) is switched off.
    const own: SlaCalendar = {
      ...office,
      isHoliday: (d) => d === '2026-12-17',
    };
    expect(elapsedMs(own, sa('2026-12-17T08:00'), sa('2026-12-17T17:00'))).toBe(0);
    expect(mins(elapsedMs(own, sa('2026-12-25T08:00'), sa('2026-12-25T10:00')))).toBe(120);
    // Without it, the built-in list applies.
    expect(elapsedMs(office, sa('2026-12-25T08:00'), sa('2026-12-25T10:00'))).toBe(0);
  });
});
