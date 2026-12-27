import { clockMinutes } from '@/lib/schedule';

/** A time entry as typed: a day and a start and end time (24-hour, as on the device). */
export interface TypedTime {
  date: string;
  start: string;
  end: string;
}

/**
 * Turns a typed day, start and end into moments. An end at or before the start means the
 * work ran past midnight, so it ends the next day: 22:00 to 02:00 is four hours, not an
 * error. Returns null while something is missing.
 */
export function entryTimes(
  t: TypedTime,
): { startedAt: Date; endedAt: Date; overnight: boolean } | null {
  const s = clockMinutes(t.start);
  const e = clockMinutes(t.end);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date) || s === null || e === null) return null;
  const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const startedAt = new Date(`${t.date}T${hhmm(s)}`);
  const endedAt = new Date(`${t.date}T${hhmm(e)}`);
  if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) return null;
  const overnight = endedAt <= startedAt;
  if (overnight) endedAt.setDate(endedAt.getDate() + 1);
  return { startedAt, endedAt, overnight };
}

/** "1 h 30 min", "45 min", "4 h". */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Today's date on this device, as YYYY-MM-DD. */
export function today(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
