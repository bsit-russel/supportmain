import { describe, expect, it } from 'vitest';
import { WEEKDAYS_8_TO_5 } from '../sla/calendar-math';
import { holidayOn } from '../sla/holidays';
import {
  classifyEntry,
  groupAt,
  roundUp,
  splitEntry,
  weightedMinutes,
  type ClassifyCalendar,
} from './classify';

const cal: ClassifyCalendar = {
  timeZone: 'Africa/Johannesburg',
  week: WEEKDAYS_8_TO_5,
  isHoliday: (d) => holidayOn(d) !== undefined,
};
const sa = (s: string) => Date.parse(`${s}:00+02:00`);
const settings = {
  block: 15,
  pay: { business: 1, afterHours: 1.5, sundayHoliday: 2 },
  bill: { business: 1, afterHours: 1.5, sundayHoliday: 2 },
};

describe('splitEntry', () => {
  it('keeps a working-day entry as business time', () => {
    expect(splitEntry(cal, sa('2026-12-17T09:00'), sa('2026-12-17T11:30'))).toEqual({
      business: 150,
      afterHours: 0,
      sundayHoliday: 0,
    });
  });
  it('splits 16:00 to 18:00 into 1 hour business and 1 hour after hours', () => {
    expect(splitEntry(cal, sa('2026-12-17T16:00'), sa('2026-12-17T18:00'))).toEqual({
      business: 60,
      afterHours: 60,
      sundayHoliday: 0,
    });
  });
  it('treats Saturday as after hours', () => {
    expect(splitEntry(cal, sa('2026-12-19T10:00'), sa('2026-12-19T12:00')).afterHours).toBe(120);
  });
  it('splits Saturday 22:00 to Sunday 02:00 at midnight', () => {
    expect(splitEntry(cal, sa('2026-12-19T22:00'), sa('2026-12-20T02:00'))).toEqual({
      business: 0,
      afterHours: 120,
      sundayHoliday: 120,
    });
  });
  it('treats Sunday night into Monday morning: Sunday part, then after hours, then business', () => {
    expect(splitEntry(cal, sa('2026-12-20T23:00'), sa('2026-12-21T09:00'))).toEqual({
      business: 60,
      afterHours: 480,
      sundayHoliday: 60,
    });
  });
  it('treats a public holiday on a weekday like a Sunday', () => {
    // Friday 25 December 2026 is Christmas Day.
    expect(splitEntry(cal, sa('2026-12-25T09:00'), sa('2026-12-25T10:00')).sundayHoliday).toBe(60);
  });
  it('always adds up to the entry length', () => {
    const s = splitEntry(cal, sa('2026-12-18T15:07'), sa('2026-12-21T01:49'));
    expect(s.business + s.afterHours + s.sundayHoliday).toBe(
      (sa('2026-12-21T01:49') - sa('2026-12-18T15:07')) / 60_000,
    );
  });
  it('is empty when the end is not after the start', () => {
    expect(splitEntry(cal, 5, 5)).toEqual({ business: 0, afterHours: 0, sundayHoliday: 0 });
  });
});

describe('per-day split', () => {
  it('puts the Sunday part of a Saturday-night entry on Sunday', () => {
    const e = classifyEntry(cal, sa('2026-12-19T22:00'), sa('2026-12-20T02:00'), settings);
    expect(e.days.map((d) => [d.date, d.rounded.afterHours, d.rounded.sundayHoliday])).toEqual([
      ['2026-12-19', 120, 0],
      ['2026-12-20', 0, 120],
    ]);
    expect(e.days.reduce((t, d) => t + d.billWeighted, 0)).toBe(e.billWeighted);
  });
  it('before 27 December 2026 gives the minutes added by rounding to the day the entry ends on', () => {
    const e = classifyEntry(cal, sa('2026-12-19T23:50'), sa('2026-12-20T00:07'), settings);
    expect(e.days.map((d) => [d.date, d.raw.afterHours + d.raw.sundayHoliday])).toEqual([
      ['2026-12-19', 10],
      ['2026-12-20', 7],
    ]);
    // 17 minutes round up to 30: the extra 13 land on Sunday, the day it ends.
    expect(e.days[1]!.rounded.sundayHoliday).toBe(20);
  });
  it('from 27 December 2026 gives them to the group that holds most of the entry, on its day', () => {
    const e = classifyEntry(cal, sa('2027-01-09T23:50'), sa('2027-01-10T00:07'), settings);
    // 10 minutes after hours against 7 on Sunday: the extra 13 go to after hours.
    expect(e.days[0]!.rounded.afterHours).toBe(23);
    expect(e.days[1]!.rounded.sundayHoliday).toBe(7);
  });
  it('does not let a few minutes after hours turn the whole round-up into overtime', () => {
    // 16:00 to 17:05: 60 business minutes and 5 after hours, rounded to 75.
    const e = classifyEntry(cal, sa('2027-01-06T16:00'), sa('2027-01-06T17:05'), settings);
    expect(e.rounded.afterHours).toBe(5);
    expect(e.rounded.business).toBe(70);
    expect(e.pieces.reduce((t, p) => t + p.roundedMinutes, 0)).toBe(75);
  });
  it('keeps the old rule for entries before the cut-over', () => {
    const e = classifyEntry(cal, sa('2026-12-18T16:00'), sa('2026-12-18T17:05'), settings);
    expect(e.rounded.afterHours).toBe(15);
  });
});

describe('groupAt', () => {
  it('uses the local time zone, not UTC', () => {
    // 22:30 UTC on Saturday is 00:30 Sunday in South Africa.
    expect(groupAt(cal, Date.parse('2026-12-19T22:30:00Z'))).toBe('sundayHoliday');
  });
  it('closes at the end of the window', () => {
    expect(groupAt(cal, sa('2026-12-17T16:59'))).toBe('business');
    expect(groupAt(cal, sa('2026-12-17T17:00'))).toBe('afterHours');
  });
});

describe('roundUp', () => {
  it('rounds up to the block and gives the extra to the last group', () => {
    expect(roundUp({ business: 7, afterHours: 0, sundayHoliday: 0 }, 'business', 15)).toEqual({
      business: 15,
      afterHours: 0,
      sundayHoliday: 0,
    });
    expect(roundUp({ business: 60, afterHours: 10, sundayHoliday: 0 }, 'afterHours', 15)).toEqual({
      business: 60,
      afterHours: 15,
      sundayHoliday: 0,
    });
  });
  it('leaves exact blocks and a block of 1 alone', () => {
    expect(
      roundUp({ business: 30, afterHours: 0, sundayHoliday: 0 }, 'business', 15).business,
    ).toBe(30);
    expect(roundUp({ business: 7, afterHours: 0, sundayHoliday: 0 }, 'business', 1).business).toBe(
      7,
    );
  });
});

describe('weighted time', () => {
  it('2 hours on a Sunday docks 4 hours from a block', () => {
    expect(weightedMinutes({ business: 0, afterHours: 0, sundayHoliday: 120 }, settings.bill)).toBe(
      240,
    );
  });
  it('classifies a whole entry with rounding', () => {
    const e = classifyEntry(cal, sa('2026-12-20T10:00'), sa('2026-12-20T11:07'), settings);
    expect(e.rawMinutes).toBe(67);
    expect(e.roundedMinutes).toBe(75);
    expect(e.billWeighted).toBe(150);
  });
  it('lets pay and billing multipliers differ', () => {
    const e = classifyEntry(cal, sa('2026-12-19T10:00'), sa('2026-12-19T11:00'), {
      ...settings,
      bill: { business: 1, afterHours: 2, sundayHoliday: 3 },
    });
    expect(e.payWeighted).toBe(90);
    expect(e.billWeighted).toBe(120);
  });
});

import { holidayLookup, holidayName } from './config';

describe('holiday edits', () => {
  it('counts the South African list by default', () => {
    expect(holidayLookup(true, [])('2026-12-25')).toBe(true);
    expect(holidayLookup(true, [])('2026-12-17')).toBe(false);
  });
  it('can switch the list off, keeping our own days', () => {
    const edits = [{ date: '2026-12-17', kind: 'added' as const, name: 'Declared day' }];
    const lookup = holidayLookup(false, edits);
    expect(lookup('2026-12-25')).toBe(false);
    expect(lookup('2026-12-17')).toBe(true);
  });
  it('can remove one worked-out date and add a one-off', () => {
    const edits = [
      { date: '2026-12-25', kind: 'removed' as const, name: '' },
      { date: '2026-12-18', kind: 'added' as const, name: 'Declared' },
    ];
    const lookup = holidayLookup(true, edits);
    expect(lookup('2026-12-25')).toBe(false);
    expect(lookup('2026-12-18')).toBe(true);
    expect(holidayName(true, edits, '2026-12-18')).toBe('Declared');
    expect(holidayName(true, edits, '2026-12-25')).toBeUndefined();
    expect(holidayName(true, edits, '2026-12-26')).toBe('Day of Goodwill');
  });
});
