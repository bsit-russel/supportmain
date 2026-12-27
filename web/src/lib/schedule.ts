/**
 * The schedule form's arithmetic: a day, a start, a duration and an end, where any two of
 * start, duration and end fill in the third.
 */

export interface ScheduleValue {
  /** YYYY-MM-DD, the day it starts. */
  date: string;
  /** HH:MM. */
  start: string;
  /** H:MM, such as 1:30. */
  duration: string;
  /** HH:MM; earlier than the start means the next day. */
  end: string;
}

/** Choosing a start with no duration or end yet gives it this duration, ready to be changed. */
export const DEFAULT_DURATION = '0:30';

export const EMPTY_SCHEDULE: ScheduleValue = {
  date: '',
  start: '',
  duration: '',
  end: '',
};

/** Nothing chosen yet. */
export function scheduleIsBlank(v: ScheduleValue): boolean {
  return !v.date && !v.start && !v.duration && !v.end;
}

const pad = (n: number) => String(n).padStart(2, '0');
const DAY = 24 * 60;

/** Minutes since midnight for "HH:MM", or null. */
export function clockMinutes(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/** Minutes for a duration typed as "1:30", "1h30", "1h", "45m" or "90", or null. */
export function durationMinutes(text: string): number | null {
  const t = text.trim().toLowerCase();
  let m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (m) return Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
  m = /^(\d{1,2})\s*h\s*(?:(\d{1,2})\s*(?:m|min)?)?$/.exec(t);
  if (m) return Number(m[2] ?? 0) < 60 ? Number(m[1]) * 60 + Number(m[2] ?? 0) : null;
  m = /^(\d{1,4})\s*(?:m|min)$/.exec(t);
  if (m) return Number(m[1]);
  if (/^\d{1,4}$/.test(t)) return Number(t);
  return null;
}

export const formatClock = (minutes: number) => {
  const m = ((minutes % DAY) + DAY) % DAY;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
};

export const formatDuration = (minutes: number) =>
  `${Math.floor(minutes / 60)}:${pad(minutes % 60)}`;

/**
 * Sets one field and fills in another, the way a calendar does: the start is the anchor, so
 * a new start keeps the duration and moves the end, a new end changes the duration, and a
 * new duration moves the end. With no start yet, a duration and an end give the start.
 */
export function updateSchedule(
  value: ScheduleValue,
  field: keyof ScheduleValue,
  text: string,
  defaultDuration: string = DEFAULT_DURATION,
): ScheduleValue {
  const next: ScheduleValue = { ...value, [field]: text };
  if (field === 'date') return next;
  if (field === 'start' && !next.duration && !next.end) next.duration = defaultDuration;
  const start = clockMinutes(next.start);
  const duration = durationMinutes(next.duration);
  const end = clockMinutes(next.end);
  if (start !== null && (field === 'start' || field === 'duration')) {
    if (duration !== null && duration > 0) next.end = formatClock(start + duration);
    else if (field === 'start' && end !== null) next.duration = spanOf(start, end);
  } else if (start !== null && field === 'end' && end !== null) {
    next.duration = spanOf(start, end);
  } else if (start === null && duration !== null && duration > 0 && end !== null) {
    next.start = formatClock(end - duration);
  }
  return next;
}

/** The time from a start to an end; an end at or before the start is the next day. */
const spanOf = (start: number, end: number) =>
  formatDuration(end > start ? end - start : end - start + DAY);

/** The moments it covers, once the day, start and duration (or end) make sense. */
export function scheduleTimes(v: ScheduleValue): { start: Date; end: Date } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) return null;
  const start = clockMinutes(v.start);
  if (start === null) return null;
  let duration = durationMinutes(v.duration);
  if (duration === null) {
    const end = clockMinutes(v.end);
    if (end === null) return null;
    duration = end > start ? end - start : end - start + DAY;
  }
  if (duration <= 0 || duration > DAY) return null;
  const from = new Date(`${v.date}T${formatClock(start)}`);
  if (Number.isNaN(from.getTime())) return null;
  return { start: from, end: new Date(from.getTime() + duration * 60_000) };
}

/**
 * What to send: the moments once filled in, null when everything is empty (no booking), and
 * undefined while it is half done.
 */
export function scheduleToSend(
  v: ScheduleValue,
): { start: string; end: string } | null | undefined {
  if (scheduleIsBlank(v)) return null;
  const t = scheduleTimes(v);
  return t ? { start: t.start.toISOString(), end: t.end.toISOString() } : undefined;
}

/** The form's values for an existing booking (in the device's time), or empty ones. */
export function scheduleFrom(start: string | null, end: string | null): ScheduleValue {
  if (!start || !end) return EMPTY_SCHEDULE;
  const s = new Date(start);
  const e = new Date(end);
  const minutes = Math.round((e.getTime() - s.getTime()) / 60_000);
  return {
    date: `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`,
    start: `${pad(s.getHours())}:${pad(s.getMinutes())}`,
    duration: formatDuration(minutes),
    end: `${pad(e.getHours())}:${pad(e.getMinutes())}`,
  };
}
