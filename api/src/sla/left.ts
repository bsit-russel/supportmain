import type { TicketView } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import { holidayLookup, loadHolidayEdits, loadTimeSettings } from '../timesheets/config';
import { ALWAYS, MINUTE, elapsedMs, type SlaCalendar, type Week } from './calendar-math';

const LONG_OVERDUE_MS = 30 * 24 * 60 * MINUTE;

/**
 * Fills in how many business minutes each running or breached SLA clock has left (negative
 * once past due), counted in the ticket's own customer hours. The due times are exact
 * instants, so the time left is simply the business time between now and then. One small query
 * loads the calendars for the whole page, however many tickets it holds.
 */
export async function attachTimeLeft(
  client: PoolClient,
  views: readonly TicketView[],
  now: number = Date.now(),
): Promise<void> {
  const open = views.filter((v) => v.sla && (v.sla.response.dueAt || v.sla.resolution.dueAt));
  if (open.length === 0) return;
  const zone = (
    await client.query<{ time_zone: string }>('SELECT time_zone FROM organisations LIMIT 1')
  ).rows[0]?.time_zone;
  if (!zone) return;
  const { rows } = await client.query<{
    company_id: string | null;
    week: Week;
    skip_holidays: boolean;
  }>('SELECT company_id, week, skip_holidays FROM sla_calendars');
  const own = new Map(rows.filter((r) => r.company_id).map((r) => [r.company_id!, r]));
  const standard = rows.find((r) => r.company_id === null);
  if (!standard) return;
  const isHoliday = holidayLookup(
    (await loadTimeSettings(client)).zaHolidays,
    await loadHolidayEdits(client),
  );
  const always: SlaCalendar = { timeZone: zone, week: ALWAYS, skipHolidays: false };

  for (const v of open) {
    const row = (v.company && own.get(v.company.id)) || standard;
    const cal: SlaCalendar = v.sla!.always
      ? always
      : { timeZone: zone, week: row.week, skipHolidays: row.skip_holidays, isHoliday };
    for (const clock of [v.sla!.response, v.sla!.resolution]) {
      if (!clock.dueAt || (clock.state !== 'running' && clock.state !== 'paused')) continue;
      const due = Date.parse(clock.dueAt);
      if (due >= now) {
        clock.leftMinutes = Math.floor(elapsedMs(cal, now, due) / MINUTE);
      } else if (now - due > LONG_OVERDUE_MS) {
        // The business-hours maths walks day by day; a very old breach shows plain elapsed time.
        clock.leftMinutes = -Math.floor((now - due) / MINUTE);
      } else {
        clock.leftMinutes = -Math.floor(elapsedMs(cal, due, now) / MINUTE);
      }
    }
  }
}
