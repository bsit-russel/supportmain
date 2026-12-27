import type { CalendarItem, CalendarItemKind, CalendarResponse } from '@supportmain/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD in the device's time. */
export const isoDay = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

export function addDays(d: Date, days: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + days);
  return x;
}

/** The Monday on or before a day. */
export function mondayOf(d: Date): Date {
  return addDays(startOfDay(d), -((d.getDay() + 6) % 7));
}

/** A calendar item ready to draw: its times as dates, and what it looks like. */
export interface Entry {
  item: CalendarItem;
  start: Date;
  /** Always after start: a point in time (a due time) is drawn as half an hour. */
  end: Date;
  /** The day an all-day entry sits on (YYYY-MM-DD), else null. */
  day: string | null;
}

const POINT_MS = 30 * 60_000;

export function toEntry(item: CalendarItem): Entry {
  const start = new Date(item.start);
  const end = item.end ? new Date(item.end) : new Date(start.getTime() + POINT_MS);
  return { item, start, end, day: item.allDay ? item.date : null };
}

/** Whose items are shown: one person, or everyone in a team or department. */
export type Scope = { userId: string } | { nodeId: string | null };

/** Everything one person (or one team) has between two moments. Kept while the next range loads. */
export function useCalendar(scope: Scope, from: Date, to: Date) {
  const id = 'userId' in scope ? scope.userId : scope.nodeId;
  const query = useQuery({
    queryKey: [
      'calendar',
      'userId' in scope ? 'person' : 'node',
      id,
      from.toISOString(),
      to.toISOString(),
    ],
    queryFn: () =>
      api<CalendarResponse>(
        `/calendar?${new URLSearchParams({
          ...('userId' in scope ? { userId: scope.userId } : { nodeId: scope.nodeId! }),
          from: from.toISOString(),
          to: to.toISOString(),
        }).toString()}`,
      ),
    placeholderData: keepPreviousData,
    enabled: id !== null,
  });
  const entries = id === null ? [] : (query.data?.items ?? []).map(toEntry);
  return { entries, isPending: query.isPending, error: query.error };
}

/** The first letters of a name, for marking whose an entry is in a team view. */
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');

/** Where an entry was dropped: a day, and for the time grid the minutes into that day. */
export interface DropTarget {
  day: Date;
  /** Minutes from midnight (snapped), or null when only the day is known (the month view). */
  minutes: number | null;
}

/** Your own tasks, booked ticket slots and booked subtask slots can be moved. A due time is not moved by dragging. */
export const canDrag = (e: Entry) =>
  e.item.kind === 'task' || e.item.why === 'scheduled' || e.item.why === 'booked';

export const SNAP_MINUTES = 15;

/** Where a drop would land, shown while dragging: a day, and the stretch of it for a timed entry. */
export interface DropPreview {
  iso: string;
  /** Minutes from midnight, or null to mark the whole day. */
  startMinutes: number | null;
  length: number;
}

/** Where an entry would start and end once dropped on a target; its length is kept. */
export function movedTo(entry: Entry, target: DropTarget): { start: Date; end: Date } {
  const day = startOfDay(target.day);
  const length = entry.end.getTime() - entry.start.getTime();
  let start: Date;
  if (entry.day !== null)
    start = day; // all day stays all day
  else if (target.minutes === null) {
    start = new Date(day);
    start.setHours(entry.start.getHours(), entry.start.getMinutes(), 0, 0);
  } else {
    start = new Date(day);
    start.setMinutes(target.minutes);
  }
  return { start, end: new Date(start.getTime() + length) };
}

/** Entries with a time that touch a day (an overnight booking shows on both days). */
export function timedOn(entries: readonly Entry[], day: Date): Entry[] {
  const from = startOfDay(day);
  const to = addDays(from, 1);
  return entries.filter((e) =>
    e.day !== null
      ? false
      : e.item.end
        ? e.end > from && e.start < to
        : // A point in time (a due time) belongs to the day it falls on only.
          e.start >= from && e.start < to,
  );
}

/** Entries that only have a day. */
export function allDayOn(entries: readonly Entry[], day: Date): Entry[] {
  const iso = isoDay(day);
  return entries.filter((e) => e.day === iso);
}

/** Everything on a day, all-day first, then by time. */
export function entriesOn(entries: readonly Entry[], day: Date): Entry[] {
  return [
    ...allDayOn(entries, day),
    ...timedOn(entries, day).sort((a, b) => a.start.getTime() - b.start.getTime()),
  ];
}

/** Colour by kind: teal for tickets, soft blue for tasks, soft orange for site visits. */
export const KIND_STYLE: Record<CalendarItemKind, string> = {
  ticket: 'bg-teal-600 text-white',
  task: 'bg-sky-100 text-sky-900 dark:bg-sky-900/50 dark:text-sky-100',
  site_visit: 'bg-orange-100 text-orange-900 dark:bg-orange-900/40 dark:text-orange-100',
};

/** Public holidays: a soft pastel lime, apart from tickets (teal), tasks (sky) and site visits (orange), that never follows the accent colour. */
export const HOLIDAY_STYLE = 'bg-lime-200 text-lime-900 dark:bg-lime-900/60 dark:text-lime-100';

export const KIND_LABEL: Record<CalendarItemKind, string> = {
  ticket: 'Ticket',
  task: 'Task',
  site_visit: 'Site visit',
};

export const clock = new Intl.DateTimeFormat('en-ZA', { hour: '2-digit', minute: '2-digit' });

/** What hovering an entry says. */
export function entryTitle(e: Entry): string {
  const { item } = e;
  const when = e.day
    ? 'All day'
    : item.end
      ? `${clock.format(e.start)} to ${clock.format(e.end)}`
      : clock.format(e.start);
  const why = item.why === 'due' || item.why === 'subtask' ? 'Due · ' : '';
  const where = item.visit
    ? ` · ${item.visit.site}, ${item.visit.address.replace(/\s*\n\s*/g, ', ')}`
    : '';
  return `${when} · ${KIND_LABEL[item.kind]}: ${why}${item.title}${where}${item.owner.name ? ` (${item.owner.name})` : ''}`;
}
