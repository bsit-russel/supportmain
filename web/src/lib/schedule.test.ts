import { describe, expect, it } from 'vitest';
import {
  durationMinutes,
  EMPTY_SCHEDULE,
  scheduleFrom,
  scheduleTimes,
  scheduleToSend,
  updateSchedule,
  type ScheduleValue,
} from './schedule';

const type = (fields: [keyof ScheduleValue, string][]) =>
  fields.reduce((v, [f, text]) => updateSchedule(v, f, text), EMPTY_SCHEDULE);

describe('schedule form', () => {
  it('reads durations the ways people type them', () => {
    expect(durationMinutes('1:30')).toBe(90);
    expect(durationMinutes('1h30')).toBe(90);
    expect(durationMinutes('2h')).toBe(120);
    expect(durationMinutes('45m')).toBe(45);
    expect(durationMinutes('90')).toBe(90);
    expect(durationMinutes('1:75')).toBeNull();
    expect(durationMinutes('soon')).toBeNull();
  });

  it('fills in the end from a start and duration', () => {
    expect(
      type([
        ['start', '09:00'],
        ['duration', '1:30'],
      ]).end,
    ).toBe('10:30');
  });

  it('fills in the duration from a start and end, past midnight too', () => {
    expect(
      type([
        ['start', '09:00'],
        ['end', '11:15'],
      ]).duration,
    ).toBe('2:15');
    expect(
      type([
        ['start', '22:00'],
        ['end', '02:00'],
      ]).duration,
    ).toBe('4:00');
  });

  it('gives a new start 30 minutes, ready to be changed', () => {
    const v = type([['start', '09:00']]);
    expect([v.duration, v.end]).toEqual(['0:30', '09:30']);
  });

  it('fills in the start from a duration and end', () => {
    expect(
      type([
        ['end', '17:00'],
        ['duration', '2:00'],
      ]).start,
    ).toBe('15:00');
  });

  it('keeps the start fixed, like a calendar, once the form is filled in', () => {
    let v = type([
      ['start', '09:00'],
      ['duration', '1:00'],
    ]);
    expect(v.end).toBe('10:00');
    // A new end changes the duration...
    v = updateSchedule(v, 'end', '12:00');
    expect(v).toMatchObject({ start: '09:00', duration: '3:00' });
    // ...a new duration moves the end...
    v = updateSchedule(v, 'duration', '0:30');
    expect(v).toMatchObject({ start: '09:00', end: '09:30' });
    // ...and a new start keeps the duration and moves the end.
    v = updateSchedule(v, 'start', '14:00');
    expect(v).toMatchObject({ duration: '0:30', end: '14:30' });
  });

  it('gives the moments to save, running into the next day when needed', () => {
    const v = type([
      ['date', '2026-12-14'],
      ['start', '23:00'],
      ['duration', '2:00'],
    ]);
    const t = scheduleTimes(v)!;
    expect((t.end.getTime() - t.start.getTime()) / 3_600_000).toBe(2);
    expect(t.end.getDate()).toBe(15);
    expect(scheduleToSend(EMPTY_SCHEDULE)).toBeNull();
    expect(scheduleToSend({ ...EMPTY_SCHEDULE, date: '2026-12-14' })).toBeUndefined();
  });

  it('reads back an existing booking', () => {
    const v = scheduleFrom('2026-12-14T07:00:00.000Z', '2026-12-14T08:30:00.000Z');
    expect(v.duration).toBe('1:30');
    expect(scheduleToSend(v)).toEqual({
      start: '2026-12-14T07:00:00.000Z',
      end: '2026-12-14T08:30:00.000Z',
    });
  });
});
