import { MINUTE, localParts, localToInstant, nextDay, type Week } from '../sla/calendar-math';

/**
 * Time groups for timesheets and billing. Every minute of a time
 * entry belongs to exactly one group:
 *  - sundayHoliday: any time on a Sunday or a public holiday (own day, local time);
 *  - business: inside the opening hours of that weekday;
 *  - afterHours: everything else (evenings, nights, Saturdays).
 * Everything here is pure, so it is tested without a database. Entries are split at the
 * edges of the groups and at midnight, so an overnight entry gets its Sunday part counted
 * as Sunday. It runs when a report is made and is never stored.
 */
export const TIME_GROUPS = ['business', 'afterHours', 'sundayHoliday'] as const;
export type TimeGroup = (typeof TIME_GROUPS)[number];

export interface ClassifyCalendar {
  timeZone: string;
  /** Opening hours by weekday, Sunday first (the SLA default calendar). */
  week: Week;
  /** Whether a local date (YYYY-MM-DD) is a public holiday. */
  isHoliday: (date: string) => boolean;
}

export interface GroupMinutes {
  business: number;
  afterHours: number;
  sundayHoliday: number;
}

export const emptyGroups = (): GroupMinutes => ({ business: 0, afterHours: 0, sundayHoliday: 0 });

const pad = (n: number) => String(n).padStart(2, '0');
const isoDate = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** The group a single instant falls in. */
export function groupAt(cal: ClassifyCalendar, instant: number): TimeGroup {
  const l = localParts(instant, cal.timeZone);
  const weekday = new Date(Date.UTC(l.year, l.month - 1, l.day)).getUTCDay();
  if (weekday === 0 || cal.isHoliday(isoDate(l.year, l.month, l.day))) return 'sundayHoliday';
  const window = cal.week[weekday];
  if (window && l.minute >= window[0] && l.minute < window[1]) return 'business';
  return 'afterHours';
}

/**
 * Splits [start, end) into whole minutes per group. Works in whole minutes: the entry's
 * length is rounded up to a minute first (as `time_entries.duration_minutes` is), and any
 * part-minute stays with the last piece, so the groups always add up to the entry's length.
 */
export function splitEntry(cal: ClassifyCalendar, start: number, end: number): GroupMinutes {
  const result = emptyGroups();
  for (const p of splitPieces(cal, start, end)) result[p.group] += p.minutes;
  return result;
}

/** One stretch of an entry inside one group on one local day. */
export interface Piece {
  /** Start and end of the stretch, in milliseconds. */
  from: number;
  to: number;
  /** The local date (YYYY-MM-DD) the stretch falls on. */
  date: string;
  group: TimeGroup;
  minutes: number;
}

/** The entry cut into stretches by group and by local day, in order; they add up to its length. */
export function splitPieces(cal: ClassifyCalendar, start: number, end: number): Piece[] {
  const pieces: Piece[] = [];
  if (!(end > start)) return pieces;
  const total = Math.ceil((end - start) / MINUTE);
  // Cut points: the ends, each local midnight, and each day's opening and closing time.
  const a = localParts(start, cal.timeZone);
  let [y, m, d] = [a.year, a.month, a.day];
  const cuts = new Set<number>([start, end]);
  for (let i = 0; i < 400; i++) {
    const midnight = localToInstant(y, m, d, 0, cal.timeZone);
    if (midnight >= end) break;
    cuts.add(midnight);
    const window = cal.week[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    if (window) {
      cuts.add(localToInstant(y, m, d, window[0], cal.timeZone));
      cuts.add(localToInstant(y, m, d, window[1], cal.timeZone));
    }
    [y, m, d] = nextDay(y, m, d);
  }
  const points = [...cuts].filter((c) => c >= start && c <= end).sort((p, q) => p - q);
  let used = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const from = points[i]!;
    const to = points[i + 1]!;
    if (to === from) continue;
    const mid = from + (to - from) / 2;
    const l = localParts(mid, cal.timeZone);
    const minutes = Math.min(total - used, Math.round((to - from) / MINUTE));
    pieces.push({
      from,
      to,
      date: isoDate(l.year, l.month, l.day),
      group: groupAt(cal, mid),
      minutes,
    });
    used += minutes;
  }
  // Rounding of the pieces can leave a minute over or under: the last stretch takes it.
  if (used !== total && pieces.length > 0) pieces[pieces.length - 1]!.minutes += total - used;
  return pieces.filter((p) => p.minutes > 0);
}

/**
 * Rounds an entry up to a block (15 minutes by default). The added minutes go to the group
 * given (the one holding most of the entry). A block of 0 or 1
 * leaves the entry alone.
 */
export function roundUp(minutes: GroupMinutes, endGroup: TimeGroup, block: number): GroupMinutes {
  const raw = minutes.business + minutes.afterHours + minutes.sundayHoliday;
  if (block <= 1 || raw === 0) return { ...minutes };
  const extra = Math.ceil(raw / block) * block - raw;
  return { ...minutes, [endGroup]: minutes[endGroup] + extra };
}

/**
 * Entries that start on or after 27 December 2026 (South African midnight) use the new rounding
 * rule; earlier ones keep the old one (extra minutes in the group the entry ends in), so past
 * invoices and payroll don't change.
 */
export const DOMINANT_ROUNDING_FROM = Date.UTC(2026, 11, 26, 22, 0);

/** The group with the most minutes; on a tie the one that appears later on the entry. */
function dominantGroup(raw: GroupMinutes, pieces: Piece[]): TimeGroup {
  let best: TimeGroup = pieces.length > 0 ? pieces[pieces.length - 1]!.group : 'business';
  for (let i = pieces.length - 1; i >= 0; i--) {
    const g = pieces[i]!.group;
    if (raw[g] > raw[best]) best = g;
  }
  return best;
}

export interface Multipliers {
  business: number;
  afterHours: number;
  sundayHoliday: number;
}

/** Minutes counted against a multiplier set: 2 hours on a Sunday at 2x is 4 hours. */
export function weightedMinutes(minutes: GroupMinutes, multipliers: Multipliers): number {
  let total = 0;
  for (const g of TIME_GROUPS) total += minutes[g] * multipliers[g];
  return total;
}

export interface DayMinutes {
  date: string;
  raw: GroupMinutes;
  rounded: GroupMinutes;
  payWeighted: number;
  billWeighted: number;
}

export interface ClassifiedEntry {
  /** The entry cut by day and group (rounding's extra minutes are on the last one). */
  pieces: (Piece & { roundedMinutes: number })[];
  /** The same minutes by local day, so an overnight entry's Sunday part lands on Sunday. */
  days: DayMinutes[];
  raw: GroupMinutes;
  rounded: GroupMinutes;
  rawMinutes: number;
  roundedMinutes: number;
  payWeighted: number;
  billWeighted: number;
}

export interface ClassifySettings {
  block: number;
  pay: Multipliers;
  bill: Multipliers;
}

export function classifyEntry(
  cal: ClassifyCalendar,
  start: number,
  end: number,
  settings: ClassifySettings,
): ClassifiedEntry {
  const pieces = splitPieces(cal, start, end);
  const raw = emptyGroups();
  for (const p of pieces) raw[p.group] += p.minutes;
  // Rounding's extra minutes go to the group holding most of the entry (a tie goes to the
  // later group on the entry), so a few after-hours minutes at the end of a business-hours
  // entry cannot pull the whole round-up into overtime.
  const roundGroup =
    start < DOMINANT_ROUNDING_FROM
      ? groupAt(cal, Math.max(start, end - 1))
      : dominantGroup(raw, pieces);
  const rounded = roundUp(raw, roundGroup, settings.block);
  const sum = (g: GroupMinutes) => g.business + g.afterHours + g.sundayHoliday;
  // Per local day; the minutes added by rounding belong to the day the entry ends on.
  const byDate = new Map<string, { raw: GroupMinutes; rounded: GroupMinutes }>();
  for (const p of pieces) {
    const day = byDate.get(p.date) ?? { raw: emptyGroups(), rounded: emptyGroups() };
    day.raw[p.group] += p.minutes;
    day.rounded[p.group] += p.minutes;
    byDate.set(p.date, day);
  }
  const extra = sum(rounded) - sum(raw);
  // The extra sits on the last stretch of that group, on that stretch's day.
  let extraIndex = -1;
  pieces.forEach((p, i) => {
    if (p.group === roundGroup) extraIndex = i;
  });
  const extraDate = extraIndex >= 0 ? pieces[extraIndex]!.date : null;
  if (extra > 0 && extraDate) byDate.get(extraDate)!.rounded[roundGroup] += extra;
  const extraOnLast = extra > 0 ? extra : 0;
  const pieceList = pieces.map((p, i) => ({
    ...p,
    roundedMinutes: p.minutes + (i === extraIndex ? extraOnLast : 0),
  }));
  const days: DayMinutes[] = [...byDate.entries()].map(([date, d]) => ({
    date,
    raw: d.raw,
    rounded: d.rounded,
    payWeighted: weightedMinutes(d.rounded, settings.pay),
    billWeighted: weightedMinutes(d.rounded, settings.bill),
  }));
  return {
    pieces: pieceList,
    days,
    raw,
    rounded,
    rawMinutes: sum(raw),
    roundedMinutes: sum(rounded),
    payWeighted: weightedMinutes(rounded, settings.pay),
    billWeighted: weightedMinutes(rounded, settings.bill),
  };
}
