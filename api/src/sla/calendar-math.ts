import { holidayOn } from './holidays';

/**
 * Business-hours arithmetic for the SLA clock. Everything here is pure (no database, no
 * clock), so it can be tested thoroughly: how many working minutes lie between two instants,
 * and what instant is N working minutes after another, for a weekly pattern of opening
 * hours in a time zone, optionally skipping South African public holidays.
 */

/** A day's opening window, in minutes from local midnight: [start, end), 0 <= start < end <= 1440. */
export type Window = readonly [start: number, end: number];

/** Opening hours by weekday, index 0 = Sunday ... 6 = Saturday; null = closed all day. */
export type Week = readonly [
  Window | null,
  Window | null,
  Window | null,
  Window | null,
  Window | null,
  Window | null,
  Window | null,
];

export interface SlaCalendar {
  timeZone: string;
  week: Week;
  /** Public holidays are treated as closed days. */
  skipHolidays: boolean;
  /** Which dates are holidays (the organisation's editable calendar); built-in list if absent. */
  isHoliday?: (date: string) => boolean;
}

export const MINUTE = 60_000;
const DAY_CAP = 3660; // never walk more than ten years: guards against an all-closed calendar

/** Monday to Friday, 08:00 to 17:00: the default for every customer. */
export const WEEKDAYS_8_TO_5: Week = [
  null,
  [8 * 60, 17 * 60],
  [8 * 60, 17 * 60],
  [8 * 60, 17 * 60],
  [8 * 60, 17 * 60],
  [8 * 60, 17 * 60],
  null,
];

/** Every minute of every day: a 24/7 clock. */
export const ALWAYS: Week = [
  [0, 1440],
  [0, 1440],
  [0, 1440],
  [0, 1440],
  [0, 1440],
  [0, 1440],
  [0, 1440],
];

/** Says what is wrong with a week of opening hours, or null when it is usable. */
export function weekProblem(week: unknown): string | null {
  if (!Array.isArray(week) || week.length !== 7) return 'Give the opening hours for all 7 days.';
  let open = 0;
  for (const day of week) {
    if (day === null) continue;
    if (
      !Array.isArray(day) ||
      day.length !== 2 ||
      !Number.isInteger(day[0]) ||
      !Number.isInteger(day[1]) ||
      day[0] < 0 ||
      day[1] > 1440 ||
      day[0] >= day[1]
    ) {
      return 'Each open day needs a start before its end, within one day.';
    }
    open++;
  }
  return open === 0 ? 'At least one day must be open.' : null;
}

// --- time zones -----------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export interface Local {
  year: number;
  month: number; // 1-12
  day: number;
  /** Minutes since local midnight, with the seconds as a fraction. */
  minute: number;
}

export function localParts(instant: number, timeZone: string): Local {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(instant))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    minute: parts.hour! * 60 + parts.minute! + parts.second! / 60,
  };
}

/** The zone's offset from UTC at an instant, in milliseconds (local minus UTC). */
function offsetAt(instant: number, timeZone: string): number {
  const l = localParts(instant, timeZone);
  const asUtc = Date.UTC(l.year, l.month - 1, l.day, 0, 0, 0) + l.minute * MINUTE;
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant at which the wall clock in `timeZone` reads `minute` on the given local date. */
export function localToInstant(
  year: number,
  month: number,
  day: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month - 1, day, 0, 0, 0) + minute * MINUTE;
  let guess = wall - offsetAt(wall, timeZone);
  guess = wall - offsetAt(guess, timeZone); // second pass settles dates next to a clock change
  return guess;
}

const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

export function nextDay(y: number, m: number, d: number): [number, number, number] {
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
}

/** The opening window of a local date as instants, or null when closed that day. */
function windowOn(
  cal: SlaCalendar,
  y: number,
  m: number,
  d: number,
): { start: number; end: number } | null {
  const w = cal.week[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
  if (!w) return null;
  if (
    cal.skipHolidays &&
    (cal.isHoliday ? cal.isHoliday(iso(y, m, d)) : !!holidayOn(iso(y, m, d)))
  ) {
    return null;
  }
  return {
    start: localToInstant(y, m, d, w[0], cal.timeZone),
    end: localToInstant(y, m, d, w[1], cal.timeZone),
  };
}

/** Milliseconds of opening hours between two instants (0 if `to` is not after `from`). */
export function elapsedMs(cal: SlaCalendar, from: number, to: number): number {
  if (!(to > from)) return 0;
  const a = localParts(from, cal.timeZone);
  let [y, m, d] = [a.year, a.month, a.day];
  let total = 0;
  for (let i = 0; i < DAY_CAP; i++) {
    const w = windowOn(cal, y, m, d);
    if (w) {
      if (w.start >= to) {
        // Windows only move forward in time, so nothing later can count.
        break;
      }
      total += Math.max(0, Math.min(w.end, to) - Math.max(w.start, from));
    } else if (localToInstant(y, m, d, 0, cal.timeZone) >= to) {
      break;
    }
    [y, m, d] = nextDay(y, m, d);
  }
  return total;
}

/**
 * The instant at which `ms` of opening hours have passed since `from`. With nothing left to
 * count it returns `from` itself. Returns null if the calendar never opens.
 */
export function addMs(cal: SlaCalendar, from: number, ms: number): number | null {
  if (!(ms > 0)) return from;
  const a = localParts(from, cal.timeZone);
  let [y, m, d] = [a.year, a.month, a.day];
  let left = ms;
  for (let i = 0; i < DAY_CAP; i++) {
    const w = windowOn(cal, y, m, d);
    if (w && w.end > from) {
      const start = Math.max(w.start, from);
      const room = w.end - start;
      if (left <= room) return start + left;
      left -= room;
    }
    [y, m, d] = nextDay(y, m, d);
  }
  return null;
}

/** Whether the calendar is open at an instant. */
export function isOpenAt(cal: SlaCalendar, instant: number): boolean {
  const a = localParts(instant, cal.timeZone);
  const w = windowOn(cal, a.year, a.month, a.day);
  return !!w && instant >= w.start && instant < w.end;
}
