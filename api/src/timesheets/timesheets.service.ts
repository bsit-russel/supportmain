import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  Currency,
  HolidayView,
  TimeGroupKey,
  TimeSettingsView,
  TimesheetEntry,
  TimesheetTotals,
  TimesheetView,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { canSeePrices, TimeReportService } from '../reports/time-report.service';
import { southAfricanHolidays } from '../sla/holidays';
import {
  holidayName,
  loadHolidayEdits,
  DATED_FIELDS,
  loadRateChanges,
  loadTimeConfig,
  loadStoredTimeSettings,
  loadTimeSettings,
  type DatedField,
  type TimeSettingsRow,
} from './config';
import { changeTimeSettings, listChanges, removeTimeChange } from './rate-changes';

export const GROUP_LABELS: Record<TimeGroupKey, string> = {
  business: 'Business hours',
  afterHours: 'After hours',
  sundayHoliday: 'Sundays and public holidays',
};

export function settingsView(r: TimeSettingsRow, finance = true): TimeSettingsView {
  return {
    roundingMinutes: r.roundingMinutes,
    zaHolidays: r.zaHolidays,
    pricePerKmCents: finance ? r.pricePerKmCents : 0,
    blockWarnPercent: r.blockWarnPercent,
    currency: r.currency,
    subtaskTimeRequired: r.subtaskTimeRequired,
    groups: [
      {
        key: 'business',
        label: GROUP_LABELS.business,
        pay: r.businessPay / 100,
        bill: r.businessBill / 100,
      },
      {
        key: 'afterHours',
        label: GROUP_LABELS.afterHours,
        pay: r.afterHoursPay / 100,
        bill: r.afterHoursBill / 100,
      },
      {
        key: 'sundayHoliday',
        label: GROUP_LABELS.sundayHoliday,
        pay: r.sundayHolidayPay / 100,
        bill: r.sundayHolidayBill / 100,
      },
    ],
  };
}

/** The settings in force today, with the list of dated changes. */
async function settingsWithChanges(
  client: PoolClient,
  finance: boolean,
): Promise<TimeSettingsView> {
  const view = settingsView(await loadTimeSettings(client), finance);
  const all = await loadRateChanges(client);
  view.changes = (Object.keys(DATED_FIELDS) as DatedField[])
    .filter((field) => finance || field !== 'price_per_km_cents')
    .flatMap((field) =>
      listChanges(
        all.filter((c) => c.field === field),
        (c) => c.value,
      ).map((c) => ({ field, ...c })),
    )
    .sort((a, b) => b.from.localeCompare(a.from));
  return view;
}

/** Holiday changes move SLA due times, so open tickets are worked out again. */
async function markSlaStale(client: PoolClient): Promise<void> {
  await client.query('UPDATE ticket_sla SET stale = true WHERE resolution_breached IS NULL');
}

const empty = (): TimesheetTotals => ({
  rawMinutes: 0,
  roundedMinutes: 0,
  business: 0,
  afterHours: 0,
  sundayHoliday: 0,
  payMinutes: 0,
  billedMinutes: 0,
});

function addTotals(t: TimesheetTotals, e: TimesheetTotals): void {
  t.rawMinutes += e.rawMinutes;
  t.roundedMinutes += e.roundedMinutes;
  t.business += e.business;
  t.afterHours += e.afterHours;
  t.sundayHoliday += e.sundayHoliday;
  t.payMinutes += e.payMinutes;
  t.billedMinutes += e.billedMinutes;
}

/** Reads the dates and names out of an iCalendar (.ics) file's events. */
export function parseIcs(text: string): { date: string; name: string }[] {
  const lines = text
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .split(/\r?\n/);
  const out: { date: string; name: string }[] = [];
  let date: string | null = null;
  let name = '';
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      date = null;
      name = '';
    } else if (/^DTSTART[;:]/.test(line)) {
      const m = /(\d{4})(\d{2})(\d{2})/.exec(line.slice(line.lastIndexOf(':') + 1));
      if (m) date = `${m[1]}-${m[2]}-${m[3]}`;
    } else if (/^SUMMARY[;:]/.test(line)) {
      name = line
        .slice(line.indexOf(':') + 1)
        .replace(/\\([,;nN\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? ' ' : c))
        .trim()
        .slice(0, 200);
    } else if (line === 'END:VEVENT' && date && name) {
      if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date)
        out.push({ date, name });
      date = null;
    }
    if (out.length > 1000) break;
  }
  return out;
}

@Injectable()
export class TimesheetsService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly reports: TimeReportService,
  ) {}

  settings(s: ActiveSession, access: Access): Promise<TimeSettingsView> {
    return withOrganisation(this.pool, s.organisationId, async (client) =>
      settingsWithChanges(client, canSeePrices(access)),
    );
  }

  async saveSettings(
    s: ActiveSession,
    body: {
      roundingMinutes?: number;
      pricePerKmCents?: number;
      blockWarnPercent: number;
      currency: Currency;
      subtaskTimeRequired?: boolean;
      groups?: Partial<Record<TimeGroupKey, { pay?: number; bill?: number }>>;
      effectiveFrom?: string;
    },
  ): Promise<TimeSettingsView> {
    const x = (n: number | undefined) => (n === undefined ? undefined : Math.round(n * 100));
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const g = body.groups ?? {};
      const next: Partial<Record<DatedField, number>> = {
        rounding_minutes: body.roundingMinutes,
        business_pay: x(g.business?.pay),
        business_bill: x(g.business?.bill),
        after_hours_pay: x(g.afterHours?.pay),
        after_hours_bill: x(g.afterHours?.bill),
        sunday_holiday_pay: x(g.sundayHoliday?.pay),
        sunday_holiday_bill: x(g.sundayHoliday?.bill),
        price_per_km_cents: body.pricePerKmCents,
      };
      const stored = await loadStoredTimeSettings(client);
      // Changes to rounding, multipliers and the km price are dated, before the one stored
      // value is overwritten.
      const changed = await changeTimeSettings(
        client,
        s.organisationId,
        stored,
        next,
        body.effectiveFrom ?? null,
      );
      const value = (field: DatedField) => next[field] ?? stored[DATED_FIELDS[field]];
      await client.query(
        `INSERT INTO time_settings (organisation_id, rounding_minutes, business_pay, business_bill,
                after_hours_pay, after_hours_bill, sunday_holiday_pay, sunday_holiday_bill,
                price_per_km_cents, block_warn_percent, currency, subtask_time_required)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (organisation_id) DO UPDATE SET rounding_minutes = $2, business_pay = $3,
           business_bill = $4, after_hours_pay = $5, after_hours_bill = $6,
           sunday_holiday_pay = $7, sunday_holiday_bill = $8, price_per_km_cents = $9,
           block_warn_percent = $10, currency = $11, subtask_time_required = $12,
           updated_at = now()`,
        [
          s.organisationId,
          value('rounding_minutes'),
          value('business_pay'),
          value('business_bill'),
          value('after_hours_pay'),
          value('after_hours_bill'),
          value('sunday_holiday_pay'),
          value('sunday_holiday_bill'),
          value('price_per_km_cents'),
          body.blockWarnPercent,
          body.currency,
          body.subtaskTimeRequired ?? stored.subtaskTimeRequired,
        ],
      );
      await recordAudit(client, s.organisationId, {
        action: 'time_settings.changed',
        ...actorOf(s),
        details: {
          roundingMinutes: body.roundingMinutes,
          pricePerKmCents: body.pricePerKmCents,
          blockWarnPercent: body.blockWarnPercent,
          currency: body.currency,
          ...(body.subtaskTimeRequired !== undefined
            ? { subtaskTimeRequired: body.subtaskTimeRequired }
            : {}),
          groups: g,
          ...(changed.fields.length > 0 ? { from: changed.from, dated: changed.fields } : {}),
        },
      });
      return settingsWithChanges(client, true);
    });
  }

  /** Takes back a dated change (a mistake, or one that was planned and is no longer wanted). */
  async removeChange(s: ActiveSession, field: DatedField, date: string): Promise<TimeSettingsView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      if (!(await removeTimeChange(client, field, date))) {
        throw new NotFoundException('No such change.');
      }
      await recordAudit(client, s.organisationId, {
        action: 'time_settings.changed',
        ...actorOf(s),
        details: { removedChange: { field, from: date } },
      });
      return settingsWithChanges(client, true);
    });
  }

  // ---- public holidays -------------------------------------------------------------------

  holidays(
    s: ActiveSession,
    year: number,
  ): Promise<{ zaHolidays: boolean; holidays: HolidayView[] }> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const settings = await loadTimeSettings(client);
      const edits = await loadHolidayEdits(client);
      return { zaHolidays: settings.zaHolidays, holidays: holidaysFor(year, edits) };
    });
  }

  async setZaHolidays(s: ActiveSession, enabled: boolean): Promise<void> {
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `INSERT INTO time_settings (organisation_id, za_holidays) VALUES ($1, $2)
         ON CONFLICT (organisation_id) DO UPDATE SET za_holidays = $2, updated_at = now()`,
        [s.organisationId, enabled],
      );
      await markSlaStale(client);
      await recordAudit(client, s.organisationId, {
        action: 'holiday.changed',
        ...actorOf(s),
        details: { zaHolidays: enabled },
      });
    });
  }

  async addHoliday(s: ActiveSession, date: string, name: string): Promise<void> {
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `INSERT INTO holiday_edits (organisation_id, date, kind, name) VALUES ($1, $2, 'added', $3)
         ON CONFLICT (organisation_id, date, kind) DO UPDATE SET name = $3`,
        [s.organisationId, date, name],
      );
      // Adding a day that was switched off brings it back.
      await client.query("DELETE FROM holiday_edits WHERE date = $1 AND kind = 'removed'", [date]);
      await markSlaStale(client);
      await recordAudit(client, s.organisationId, {
        action: 'holiday.changed',
        ...actorOf(s),
        details: { added: date, name },
      });
    });
  }

  /** Removes one of our own days, or switches a built-in one off. */
  async removeHoliday(s: ActiveSession, date: string): Promise<void> {
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      const own = await client.query(
        "DELETE FROM holiday_edits WHERE date = $1 AND kind = 'added'",
        [date],
      );
      let builtIn = false;
      if ((own.rowCount ?? 0) === 0) {
        const name = southAfricanHolidays(Number(date.slice(0, 4))).find(
          (h) => h.date === date,
        )?.name;
        if (!name) throw new BadRequestException('That date is not a holiday.');
        builtIn = true;
        await client.query(
          `INSERT INTO holiday_edits (organisation_id, date, kind, name) VALUES ($1, $2, 'removed', $3)
           ON CONFLICT DO NOTHING`,
          [s.organisationId, date, name],
        );
      }
      await markSlaStale(client);
      await recordAudit(client, s.organisationId, {
        action: 'holiday.changed',
        ...actorOf(s),
        details: { removed: date, builtIn },
      });
    });
  }

  async restoreHoliday(s: ActiveSession, date: string): Promise<void> {
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      const done = await client.query(
        "DELETE FROM holiday_edits WHERE date = $1 AND kind = 'removed'",
        [date],
      );
      if ((done.rowCount ?? 0) === 0) return;
      await markSlaStale(client);
      await recordAudit(client, s.organisationId, {
        action: 'holiday.changed',
        ...actorOf(s),
        details: { restored: date },
      });
    });
  }

  /** Adds the events of an .ics calendar as holidays, skipping dates already counted. */
  async importHolidays(s: ActiveSession, ics: string): Promise<{ added: number; skipped: number }> {
    const events = parseIcs(ics);
    if (events.length === 0) {
      throw new BadRequestException('No dated events were found in that calendar file.');
    }
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const settings = await loadTimeSettings(client);
      const edits = await loadHolidayEdits(client);
      let added = 0;
      let skipped = 0;
      const seen = new Set<string>();
      for (const e of events) {
        if (seen.has(e.date) || holidayName(settings.zaHolidays, edits, e.date)) {
          skipped++;
          continue;
        }
        seen.add(e.date);
        await client.query(
          `INSERT INTO holiday_edits (organisation_id, date, kind, name) VALUES ($1, $2, 'added', $3)
           ON CONFLICT DO NOTHING`,
          [s.organisationId, e.date, e.name],
        );
        await client.query("DELETE FROM holiday_edits WHERE date = $1 AND kind = 'removed'", [
          e.date,
        ]);
        added++;
      }
      await markSlaStale(client);
      await recordAudit(client, s.organisationId, {
        action: 'holiday.changed',
        ...actorOf(s),
        details: { imported: added, skipped },
      });
      return { added, skipped };
    });
  }

  // ---- timesheet -------------------------------------------------------------------------

  async timesheet(
    s: ActiveSession,
    access: Access,
    from: string,
    to: string,
    userId: string,
    overtime = false,
  ): Promise<TimesheetView> {
    // A colleague's timesheet follows the time report's rights; anyone may read their own.
    if (
      userId !== s.userId &&
      !access.organisationWide &&
      access.nodesWhere('reports.view').length === 0
    ) {
      throw new ForbiddenException('You can only see your own timesheet.');
    }
    const { rows, config } = await this.reports.timesheet(s, access, {
      from,
      to,
      groupBy: 'agent',
      user: userId,
    });
    const name = await withOrganisation(this.pool, s.organisationId, async (client: PoolClient) => {
      const { rows: u } = await client.query<{ display_name: string }>(
        'SELECT display_name FROM users WHERE id = $1',
        [userId],
      );
      return u[0]?.display_name ?? '';
    });
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: config.cal.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    // One row per stretch: an entry is cut at midnight and wherever the time group changes,
    // so every row reads on its own. Rounding's extra minutes are
    // on the entry's last stretch.
    const entries: TimesheetEntry[] = rows.flatMap((r) =>
      // The overtime report keeps only the stretches outside business hours.
      r.c.pieces
        .filter((p) => !overtime || p.group !== 'business')
        .map((p) => {
          const rate = (m: { business: number; afterHours: number; sundayHoliday: number }) =>
            m[p.group];
          return {
            id: r.id,
            group: p.group,
            date: p.date,
            start: clock.format(new Date(p.from)),
            end: clock.format(new Date(p.to)),
            ticket: r.ticket,
            subject: r.subject,
            company: r.company,
            billable: r.billable,
            onSite: r.onSite,
            note: r.note,
            rawMinutes: p.minutes,
            roundedMinutes: p.roundedMinutes,
            business: p.group === 'business' ? p.roundedMinutes : 0,
            afterHours: p.group === 'afterHours' ? p.roundedMinutes : 0,
            sundayHoliday: p.group === 'sundayHoliday' ? p.roundedMinutes : 0,
            payMinutes: p.roundedMinutes * rate(r.settings.pay),
            billedMinutes: r.billable ? p.roundedMinutes * rate(r.settings.bill) : 0,
          };
        }),
    );
    const byDay = new Map<string, TimesheetTotals>();
    const total = empty();
    for (const e of entries) addTotals(total, e);
    // Days are counted per local day, so an entry that crosses midnight puts each part on its
    // own day (its Sunday hours on Sunday, not on the Saturday it started).
    for (const r of rows) {
      for (const d of r.c.days) {
        const rounded = overtime ? { ...d.rounded, business: 0 } : d.rounded;
        const raw = overtime ? { ...d.raw, business: 0 } : d.raw;
        const sum = rounded.business + rounded.afterHours + rounded.sundayHoliday;
        if (sum === 0) continue;
        const day = byDay.get(d.date) ?? empty();
        const weigh = (m: typeof rounded, by: typeof r.settings.pay) =>
          m.business * by.business +
          m.afterHours * by.afterHours +
          m.sundayHoliday * by.sundayHoliday;
        addTotals(day, {
          rawMinutes: raw.business + raw.afterHours + raw.sundayHoliday,
          roundedMinutes: sum,
          business: rounded.business,
          afterHours: rounded.afterHours,
          sundayHoliday: rounded.sundayHoliday,
          payMinutes: overtime ? weigh(rounded, r.settings.pay) : d.payWeighted,
          billedMinutes: r.billable
            ? overtime
              ? weigh(rounded, r.settings.bill)
              : d.billWeighted
            : 0,
        });
        byDay.set(d.date, day);
      }
    }
    const days = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, t]) => ({
        date,
        holiday: holidayName(config.raw.zaHolidays, config.edits, date) ?? null,
        ...t,
      }));
    return {
      user: { id: userId, displayName: name },
      from,
      to,
      overtime,
      entries,
      days,
      total,
      settings: settingsView(config.raw, false),
    };
  }

  async audit(s: ActiveSession, details: Record<string, unknown>): Promise<void> {
    await withOrganisation(this.pool, s.organisationId, (client) =>
      recordAudit(client, s.organisationId, {
        action: 'timesheet.exported',
        ...actorOf(s),
        details,
      }),
    );
  }

  async loadConfig(s: ActiveSession) {
    return withOrganisation(this.pool, s.organisationId, (client) => loadTimeConfig(client));
  }
}

export function holidaysFor(
  year: number,
  edits: readonly { date: string; kind: 'added' | 'removed'; name: string }[],
): HolidayView[] {
  const removed = new Set(edits.filter((e) => e.kind === 'removed').map((e) => e.date));
  const out: HolidayView[] = southAfricanHolidays(year).map((h) => ({
    date: h.date,
    name: h.name,
    source: 'za',
    removed: removed.has(h.date),
  }));
  for (const e of edits) {
    if (e.kind === 'added' && e.date.startsWith(`${year}-`)) {
      out.push({ date: e.date, name: e.name, source: 'added', removed: false });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
