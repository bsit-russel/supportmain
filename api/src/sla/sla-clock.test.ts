import { describe, expect, it } from 'vitest';
import { MINUTE, WEEKDAYS_8_TO_5, ALWAYS, type SlaCalendar } from './calendar-math';
import { instantAtUsed, usedMs, workOutClock, type Run } from './sla';

const SA = 'Africa/Johannesburg';
const office: SlaCalendar = { timeZone: SA, week: WEEKDAYS_8_TO_5, skipHolidays: true };
const always: SlaCalendar = { timeZone: SA, week: ALWAYS, skipHolidays: false };
const sa = (s: string) => Date.parse(`${s}:00+02:00`);

describe('SLA clock from runs', () => {
  // Thursday 17 Dec 2026, 4 business hours to resolve.
  const target = 240;

  it('counts only opening hours while running', () => {
    const runs: Run[] = [{ start: sa('2026-12-17T07:00'), end: null }];
    const c = workOutClock(runs, office, sa('2026-12-17T10:00'), target, 80, 90);
    expect(c.usedMs / MINUTE).toBe(120);
    // 80% of 240 = 192 minutes: 08:00 + 192 = 11:12; 90% = 216 = 11:36; due 12:00.
    expect(c.amberAt).toBe(sa('2026-12-17T11:12'));
    expect(c.redAt).toBe(sa('2026-12-17T11:36'));
    expect(c.dueAt).toBe(sa('2026-12-17T12:00'));
    expect(c.breached).toBeNull();
  });

  it('does not tick overnight or at the weekend, and carries the rest over', () => {
    // Friday 18 Dec 2026 15:00 start, 4h target: 2h on Friday, 2h on Monday 21st.
    const runs: Run[] = [{ start: sa('2026-12-18T15:00'), end: null }];
    const c = workOutClock(runs, office, sa('2026-12-19T12:00'), target, 80, 90);
    expect(c.usedMs / MINUTE).toBe(120);
    expect(c.dueAt).toBe(sa('2026-12-21T10:00'));
  });

  it('pauses between runs and keeps the time already used', () => {
    const runs: Run[] = [
      { start: sa('2026-12-17T08:00'), end: sa('2026-12-17T09:00') }, // 1h used
      { start: sa('2026-12-17T14:00'), end: null }, // resumes after a customer reply
    ];
    const c = workOutClock(runs, office, sa('2026-12-17T14:30'), target, 80, 90);
    expect(c.usedMs / MINUTE).toBe(90);
    expect(c.dueAt).toBe(sa('2026-12-17T17:00')); // 150 minutes left from 14:30: exactly closing time
  });

  it('has no due time while paused short of the target, but keeps one already passed', () => {
    const paused: Run[] = [{ start: sa('2026-12-17T08:00'), end: sa('2026-12-17T09:00') }];
    const c = workOutClock(paused, office, sa('2026-12-17T15:00'), target, 80, 90);
    expect(c.dueAt).toBeNull();
    expect(c.amberAt).toBeNull();
    const longer: Run[] = [{ start: sa('2026-12-17T08:00'), end: sa('2026-12-17T11:30') }];
    const d = workOutClock(longer, office, sa('2026-12-17T15:00'), target, 80, 90);
    expect(d.amberAt).toBe(sa('2026-12-17T11:12')); // already reached before it paused
    expect(d.redAt).toBeNull(); // not reached: 210 of 216 minutes
    expect(d.dueAt).toBeNull();
  });

  it('gives a verdict when finished', () => {
    const runs: Run[] = [{ start: sa('2026-12-17T08:00'), end: sa('2026-12-17T11:59') }];
    expect(
      workOutClock(runs, office, sa('2026-12-17T13:00'), target, 80, 90, sa('2026-12-17T11:59'))
        .breached,
    ).toBe(false);
    const late: Run[] = [{ start: sa('2026-12-17T08:00'), end: sa('2026-12-17T12:01') }];
    const l = workOutClock(
      late,
      office,
      sa('2026-12-17T13:00'),
      target,
      80,
      90,
      sa('2026-12-17T12:01'),
    );
    expect(l.breached).toBe(true);
    expect(l.dueAt).toBeNull();
  });

  it('counts a response clock only up to the first reply', () => {
    const runs: Run[] = [{ start: sa('2026-12-17T08:00'), end: null }];
    const c = workOutClock(
      runs,
      office,
      sa('2026-12-17T15:00'),
      60,
      80,
      90,
      sa('2026-12-17T08:45'),
    );
    expect(c.usedMs / MINUTE).toBe(45);
    expect(c.breached).toBe(false);
  });

  it('a 24/7 clock ticks through the night', () => {
    const runs: Run[] = [{ start: sa('2026-12-12T22:00'), end: null }]; // Saturday night
    const c = workOutClock(runs, always, sa('2026-12-13T01:00'), 240, 80, 90);
    expect(c.usedMs / MINUTE).toBe(180);
    expect(c.dueAt).toBe(sa('2026-12-13T02:00'));
  });

  it('a ticket logged out of hours starts counting when the office opens', () => {
    const runs: Run[] = [{ start: sa('2026-12-13T20:00'), end: null }]; // Sunday evening
    const c = workOutClock(runs, office, sa('2026-12-13T22:00'), 60, 80, 90);
    expect(c.usedMs).toBe(0);
    expect(c.dueAt).toBe(sa('2026-12-14T09:00'));
  });

  it('usedMs and instantAtUsed agree', () => {
    const runs: Run[] = [
      { start: sa('2026-12-17T08:30'), end: sa('2026-12-17T10:00') },
      { start: sa('2026-12-18T09:00'), end: null },
    ];
    const now = sa('2026-12-18T11:00');
    expect(usedMs(runs, office, now) / MINUTE).toBe(90 + 120);
    const at = instantAtUsed(runs, office, now, 300 * MINUTE)!;
    expect(at).toBe(sa('2026-12-18T12:30'));
    // 100 minutes: 90 in the first run, then 10 into the second run on Friday.
    expect(instantAtUsed(runs, office, now, 100 * MINUTE)).toBe(sa('2026-12-18T09:10'));
  });
});
