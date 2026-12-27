const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The first and last day of a month on this device's calendar: 0 is this month, -1 last month. */
export function monthRange(offset: 0 | -1, now = new Date()): { from: string; to: string } {
  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  return { from: iso(first), to: iso(last) };
}

/** Minutes as decimal hours, for timesheets and billing ("1.50"). */
export function decimalHours(minutes: number): string {
  return (minutes / 60).toFixed(2);
}
