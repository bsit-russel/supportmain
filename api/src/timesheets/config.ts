import type { Currency } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import { WEEKDAYS_8_TO_5, type Week } from '../sla/calendar-math';
import { holidayOn } from '../sla/holidays';
import { localParts } from '../sla/calendar-math';
import { classifyEntry, type ClassifyCalendar, type ClassifySettings } from './classify';

export interface HolidayEdit {
  date: string;
  kind: 'added' | 'removed';
  name: string;
}

/**
 * Whether a date is a public holiday: our own added days always count; a worked-out South
 * African holiday counts unless the list is switched off or that date was removed.
 */
export function holidayLookup(
  zaHolidays: boolean,
  edits: readonly HolidayEdit[],
): (date: string) => boolean {
  const added = new Set(edits.filter((e) => e.kind === 'added').map((e) => e.date));
  const removed = new Set(edits.filter((e) => e.kind === 'removed').map((e) => e.date));
  return (date) => added.has(date) || (zaHolidays && !removed.has(date) && !!holidayOn(date));
}

/** The name of a holiday for a date, for lists and exports. */
export function holidayName(
  zaHolidays: boolean,
  edits: readonly HolidayEdit[],
  date: string,
): string | undefined {
  const own = edits.find((e) => e.kind === 'added' && e.date === date);
  if (own) return own.name;
  if (!zaHolidays || edits.some((e) => e.kind === 'removed' && e.date === date)) return undefined;
  return holidayOn(date);
}

export interface TimeSettingsRow {
  roundingMinutes: number;
  zaHolidays: boolean;
  /** Multipliers in hundredths (150 = 1.5x). */
  businessPay: number;
  businessBill: number;
  afterHoursPay: number;
  afterHoursBill: number;
  sundayHolidayPay: number;
  sundayHolidayBill: number;
  pricePerKmCents: number;
  blockWarnPercent: number;
  currency: Currency;
  subtaskTimeRequired: boolean;
}

export const DEFAULT_TIME_SETTINGS: TimeSettingsRow = {
  roundingMinutes: 15,
  zaHolidays: true,
  businessPay: 100,
  businessBill: 100,
  afterHoursPay: 150,
  afterHoursBill: 150,
  sundayHolidayPay: 200,
  sundayHolidayBill: 200,
  pricePerKmCents: 0,
  blockWarnPercent: 20,
  currency: 'ZAR',
  subtaskTimeRequired: false,
};

/** The values that are dated, by their column in `time_settings`. */
export const DATED_FIELDS = {
  rounding_minutes: 'roundingMinutes',
  business_pay: 'businessPay',
  business_bill: 'businessBill',
  after_hours_pay: 'afterHoursPay',
  after_hours_bill: 'afterHoursBill',
  sunday_holiday_pay: 'sundayHolidayPay',
  sunday_holiday_bill: 'sundayHolidayBill',
  price_per_km_cents: 'pricePerKmCents',
} as const;
export type DatedField = keyof typeof DATED_FIELDS;

export interface RateChange {
  field: DatedField;
  effectiveFrom: string;
  value: number;
}

/** The date a dated value's "everything before the first change" row carries. */
export const BASELINE_DATE = '1970-01-01';

export async function loadRateChanges(client: PoolClient): Promise<RateChange[]> {
  const { rows } = await client.query<RateChange>(
    `SELECT field, to_char(effective_from, 'YYYY-MM-DD') AS "effectiveFrom", value
     FROM time_rate_changes ORDER BY effective_from`,
  );
  return rows;
}

/** The settings as they apply to work done on a date (`changes` must be oldest first). */
export function settingsForDate(
  stored: TimeSettingsRow,
  changes: readonly RateChange[],
  date: string,
): TimeSettingsRow {
  const out = { ...stored };
  for (const c of changes) {
    if (c.effectiveFrom <= date) out[DATED_FIELDS[c.field]] = c.value;
  }
  return out;
}

export async function loadStoredTimeSettings(client: PoolClient): Promise<TimeSettingsRow> {
  const { rows } = await client.query<{
    rounding_minutes: number;
    za_holidays: boolean;
    business_pay: number;
    business_bill: number;
    after_hours_pay: number;
    after_hours_bill: number;
    sunday_holiday_pay: number;
    sunday_holiday_bill: number;
    price_per_km_cents: number;
    block_warn_percent: number;
    currency: Currency;
    subtask_time_required: boolean;
  }>('SELECT * FROM time_settings LIMIT 1');
  const r = rows[0];
  if (!r) return { ...DEFAULT_TIME_SETTINGS };
  return {
    roundingMinutes: r.rounding_minutes,
    zaHolidays: r.za_holidays,
    businessPay: r.business_pay,
    businessBill: r.business_bill,
    afterHoursPay: r.after_hours_pay,
    afterHoursBill: r.after_hours_bill,
    sundayHolidayPay: r.sunday_holiday_pay,
    sundayHolidayBill: r.sunday_holiday_bill,
    pricePerKmCents: r.price_per_km_cents,
    blockWarnPercent: r.block_warn_percent,
    currency: r.currency,
    subtaskTimeRequired: r.subtask_time_required,
  };
}

/** Today's date (YYYY-MM-DD) in the organisation's time zone. */
export async function organisationToday(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ today: string }>(
    `SELECT to_char(now() AT TIME ZONE COALESCE(
              (SELECT time_zone FROM organisations LIMIT 1), 'Africa/Johannesburg'),
              'YYYY-MM-DD') AS today`,
  );
  return rows[0]!.today;
}

/** The settings in force today. */
export async function loadTimeSettings(client: PoolClient): Promise<TimeSettingsRow> {
  return settingsForDate(
    await loadStoredTimeSettings(client),
    await loadRateChanges(client),
    await organisationToday(client),
  );
}

export async function loadHolidayEdits(client: PoolClient): Promise<HolidayEdit[]> {
  const { rows } = await client.query<HolidayEdit>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, kind, name FROM holiday_edits ORDER BY date`,
  );
  return rows;
}

export interface TimeConfig {
  cal: ClassifyCalendar;
  /** The settings in force today (for screens and warnings, not for classifying work). */
  raw: TimeSettingsRow;
  edits: HolidayEdit[];
  /** Rounding and multipliers for work done on a date. */
  settingsOn: (date: string) => ClassifySettings;
  /** The price per km, in cents, for travel on a date. */
  kmCentsOn: (date: string) => number;
}

function classifySettings(raw: TimeSettingsRow): ClassifySettings {
  return {
    block: raw.roundingMinutes,
    pay: {
      business: raw.businessPay / 100,
      afterHours: raw.afterHoursPay / 100,
      sundayHoliday: raw.sundayHolidayPay / 100,
    },
    bill: {
      business: raw.businessBill / 100,
      afterHours: raw.afterHoursBill / 100,
      sundayHoliday: raw.sundayHolidayBill / 100,
    },
  };
}

/** The local date an entry's rates come from: the day it started. */
export function entryDate(cal: ClassifyCalendar, start: number): string {
  const l = localParts(start, cal.timeZone);
  return `${l.year}-${String(l.month).padStart(2, '0')}-${String(l.day).padStart(2, '0')}`;
}

/** Classifies an entry with the rounding and multipliers in force on the day it started. */
export function classifyDated(config: TimeConfig, start: number, end: number) {
  const settings = config.settingsOn(entryDate(config.cal, start));
  return { ...classifyEntry(config.cal, start, end, settings), settings };
}

/** Everything needed to classify time: the default business hours, holidays and multipliers. */
export async function loadTimeConfig(client: PoolClient): Promise<TimeConfig> {
  const zone =
    (await client.query<{ time_zone: string }>('SELECT time_zone FROM organisations LIMIT 1'))
      .rows[0]?.time_zone ?? 'Africa/Johannesburg';
  const week =
    (
      await client.query<{ week: Week }>(
        'SELECT week FROM sla_calendars WHERE company_id IS NULL LIMIT 1',
      )
    ).rows[0]?.week ?? WEEKDAYS_8_TO_5;
  const stored = await loadStoredTimeSettings(client);
  const changes = await loadRateChanges(client);
  const raw = settingsForDate(stored, changes, await organisationToday(client));
  const edits = await loadHolidayEdits(client);
  return {
    raw,
    edits,
    cal: { timeZone: zone, week, isHoliday: holidayLookup(raw.zaHolidays, edits) },
    settingsOn: (date) => classifySettings(settingsForDate(stored, changes, date)),
    kmCentsOn: (date) => settingsForDate(stored, changes, date).pricePerKmCents,
  };
}
