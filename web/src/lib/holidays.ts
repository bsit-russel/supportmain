/**
 * South African public holidays, worked out for any year under the Public Holidays Act:
 * the fixed dates, Good Friday and Family Day from Easter, and the rule that a holiday on a
 * Sunday is also kept on the Monday after (or the next day that isn't already a holiday, as
 * in December 2022). One-off holidays the government declares, such as election days, are
 * not included; the editable holiday calendar in the timesheet settings adds them.
 */

export interface Holiday {
  /** YYYY-MM-DD. */
  date: string;
  name: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Easter Sunday (Gregorian calendar), as [month, day]. */
export function easterSunday(year: number): [number, number] {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}

function addDays(y: number, m: number, d: number, days: number): string {
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return iso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

export function southAfricanHolidays(year: number): Holiday[] {
  const [em, ed] = easterSunday(year);
  const holidays: Holiday[] = [
    { date: iso(year, 1, 1), name: 'New Year’s Day' },
    { date: iso(year, 3, 21), name: 'Human Rights Day' },
    { date: addDays(year, em, ed, -2), name: 'Good Friday' },
    { date: addDays(year, em, ed, 1), name: 'Family Day' },
    { date: iso(year, 4, 27), name: 'Freedom Day' },
    { date: iso(year, 5, 1), name: 'Workers’ Day' },
    { date: iso(year, 6, 16), name: 'Youth Day' },
    { date: iso(year, 8, 9), name: 'National Women’s Day' },
    { date: iso(year, 9, 24), name: 'Heritage Day' },
    { date: iso(year, 12, 16), name: 'Day of Reconciliation' },
    { date: iso(year, 12, 25), name: 'Christmas Day' },
    { date: iso(year, 12, 26), name: 'Day of Goodwill' },
  ];
  const taken = new Set(holidays.map((h) => h.date));
  const observed: Holiday[] = [];
  for (const h of holidays) {
    if (weekday(h.date) !== 0) continue;
    const [y, m, d] = h.date.split('-').map(Number) as [number, number, number];
    let offset = 1;
    while (taken.has(addDays(y, m, d, offset))) offset++;
    const date = addDays(y, m, d, offset);
    taken.add(date);
    observed.push({ date, name: `${h.name} (observed)` });
  }
  return [...holidays, ...observed].sort((a, b) => a.date.localeCompare(b.date));
}

/** Holidays by date for a year, cached, for quick lookups while drawing a calendar. */
const cache = new Map<number, Map<string, string>>();
export function holidayOn(date: string): string | undefined {
  const year = Number(date.slice(0, 4));
  let byDate = cache.get(year);
  if (!byDate) {
    byDate = new Map(southAfricanHolidays(year).map((h) => [h.date, h.name]));
    cache.set(year, byDate);
  }
  return byDate.get(date);
}
