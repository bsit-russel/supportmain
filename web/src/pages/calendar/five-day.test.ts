import type { CalendarItem } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { layOut } from './five-day';
import { nextHalfHour } from './quick-add';
import { allDayOn, canDrag, movedTo, timedOn, toEntry } from './shared';

const item = (key: string, over: Partial<CalendarItem>): CalendarItem => ({
  key,
  kind: 'ticket',
  title: key,
  reference: null,
  why: 'scheduled',
  start: '2026-12-14T09:00:00',
  end: null,
  allDay: false,
  date: null,
  owner: { id: 'me', name: 'Me' },
  dueAt: null,
  remindAt: null,
  visit: null,
  remindMinutes: null,
  ...over,
});
const at = (id: string, from: string, to: string) =>
  toEntry(item(id, { start: `2026-12-14T${from}`, end: `2026-12-14T${to}` }));

describe('week layout', () => {
  it('puts overlapping entries side by side, and others full width', () => {
    const placed = layOut([
      at('a', '09:00', '11:00'),
      at('b', '10:00', '12:00'),
      at('c', '11:00', '12:30'),
      at('d', '14:00', '15:00'),
    ]);
    const lanes = Object.fromEntries(placed.map((p) => [p.entry.item.key, [p.lane, p.lanes]]));
    expect(lanes).toEqual({ a: [0, 2], b: [1, 2], c: [0, 2], d: [0, 1] });
  });
});

describe('placing entries on days', () => {
  const monday = new Date(2026, 11, 14);
  const tuesday = new Date(2026, 11, 15);

  it('draws a point in time as half an hour', () => {
    const e = toEntry(item('due', { why: 'due', start: '2026-12-14T16:00:00' }));
    expect(e.end.getTime() - e.start.getTime()).toBe(30 * 60_000);
  });

  it('shows an overnight booking on both days', () => {
    const e = toEntry(item('night', { start: '2026-12-14T22:00:00', end: '2026-12-15T02:00:00' }));
    expect(timedOn([e], monday)).toHaveLength(1);
    expect(timedOn([e], tuesday)).toHaveLength(1);
    expect(timedOn([e], new Date(2026, 11, 16))).toHaveLength(0);
  });

  it('puts an all-day entry on its own day only, not in the timed grid', () => {
    const e = toEntry(item('day', { kind: 'task', why: 'task', allDay: true, date: '2026-12-15' }));
    expect(allDayOn([e], tuesday)).toHaveLength(1);
    expect(allDayOn([e], monday)).toHaveLength(0);
    expect(timedOn([e], tuesday)).toHaveLength(0);
  });

  it('keeps a due time just before midnight on its own day', () => {
    const e = toEntry(item('late', { why: 'due', start: '2026-12-14T23:50:00' }));
    expect(timedOn([e], monday)).toHaveLength(1);
    expect(timedOn([e], tuesday)).toHaveLength(0);
  });
});

describe('moving an entry', () => {
  const tuesday = new Date(2026, 11, 15);
  it('keeps the length of a booked slot and snaps to the dropped time', () => {
    const e = toEntry(item('slot', { start: '2026-12-14T09:00:00', end: '2026-12-14T11:30:00' }));
    const moved = movedTo(e, { day: tuesday, minutes: 14 * 60 + 15 });
    expect(moved.start).toEqual(new Date(2026, 11, 15, 14, 15));
    expect(moved.end).toEqual(new Date(2026, 11, 15, 16, 45));
  });
  it('keeps the time of day when only a day is dropped on (the month view)', () => {
    const e = toEntry(item('slot', { start: '2026-12-14T09:30:00', end: '2026-12-14T10:30:00' }));
    expect(movedTo(e, { day: tuesday, minutes: null }).start).toEqual(
      new Date(2026, 11, 15, 9, 30),
    );
  });
  it('keeps an all-day task all day', () => {
    const e = toEntry(
      item('t', {
        kind: 'task',
        why: 'task',
        allDay: true,
        date: '2026-12-14',
        start: '2026-12-14T00:00:00',
      }),
    );
    expect(movedTo(e, { day: tuesday, minutes: 600 }).start).toEqual(new Date(2026, 11, 15, 0, 0));
  });
  it('lets only tasks and booked slots be dragged, not a due time', () => {
    expect(canDrag(toEntry(item('a', { why: 'due' })))).toBe(false);
    expect(canDrag(toEntry(item('b', { why: 'scheduled' })))).toBe(true);
    expect(canDrag(toEntry(item('c', { kind: 'task', why: 'task' })))).toBe(true);
    // A booked subtask slot and a site visit (a booked ticket slot) move too.
    expect(canDrag(toEntry(item('d', { why: 'booked' })))).toBe(true);
    expect(canDrag(toEntry(item('e', { kind: 'site_visit', why: 'scheduled' })))).toBe(true);
  });
});

describe('the default time for a new item', () => {
  it('is the next half hour', () => {
    expect(nextHalfHour(new Date(2026, 11, 17, 10, 22, 40))).toEqual(
      new Date(2026, 11, 17, 10, 30),
    );
    expect(nextHalfHour(new Date(2026, 11, 17, 10, 30))).toEqual(new Date(2026, 11, 17, 11, 0));
    expect(nextHalfHour(new Date(2026, 11, 17, 23, 50))).toEqual(new Date(2026, 11, 18, 0, 0));
  });
});
