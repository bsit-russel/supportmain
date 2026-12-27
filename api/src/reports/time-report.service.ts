import { REFERENCE_SQL } from '../tickets/references';
import { kindCondition } from '../tickets/tickets.service';
import { Inject, Injectable } from '@nestjs/common';
import type { TimeReport, TimeReportRow } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import type { ClassifiedEntry, ClassifySettings, GroupMinutes } from '../timesheets/classify';
import { blockLedger } from '../timesheets/blocks';
import { classifyDated, entryDate, loadTimeConfig, type TimeConfig } from '../timesheets/config';

export interface TimeReportFilters {
  /** First and last day, inclusive, counted in the organisation's time zone. */
  from: string;
  to: string;
  groupBy: 'customer' | 'agent';
  company?: string;
  user?: string;
  /** Only billable (true) or only non-billable (false) time. */
  billable?: boolean;
}

/** One time entry, as exported for billing and payroll. */
export interface TimeExportRow {
  date: string;
  start: string;
  end: string;
  minutes: number;
  billable: boolean;
  onSite: boolean;
  agent: string;
  ticket: string;
  subject: string;
  company: string;
  requester: string;
  note: string;
  /** Set when the report classifies time (rounded up, split into groups, weighted). */
  roundedMinutes?: number;
  business?: number;
  afterHours?: number;
  sundayHoliday?: number;
  /** Hours counted for payroll and for billing (rounded, times the group multipliers). */
  payHours?: number;
  billedHours?: number;
  /** Billed hours taken off the customer's blocks of hours (not charged). */
  blockHours?: number;
  /** Cents: billed hours times the customer's rate; and travel at the price per km. */
  rateCents?: number | null;
  amountCents?: number;
  travelKm?: number | null;
  travelCents?: number;
}

/** Whether the person may see hourly rates, amounts and the price per km. */
export function canSeePrices(access: Access): boolean {
  return access.manageCustomers;
}

/** Cents as rand with two decimals; empty when there is nothing to show. */
export function money(cents: number | null | undefined): string {
  return cents === null || cents === undefined || cents === 0 ? '' : (cents / 100).toFixed(2);
}

/** Writes a CSV field, quoted when needed, and guarded against spreadsheet formulas. */
export function csvField(value: string | number | boolean): string {
  let text = String(value);
  // A cell starting with = + - @ (or a tab or return) is run as a formula by spreadsheets.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

type Cell = string | number;
export interface EntryTable {
  header: string[];
  lines: Cell[][];
}

/** Whole cents as a number of rand for a spreadsheet cell, or empty when there is nothing. */
function moneyNumber(cents: number | null | undefined): Cell {
  return cents === null || cents === undefined || cents === 0 ? '' : cents / 100;
}

/**
 * Every entry as a table. The currency sits in the headings, so money cells hold only numbers.
 * `text` gives the CSV's fixed decimals; otherwise real numbers for a spreadsheet.
 */
export function entryTable(
  rows: readonly TimeExportRow[],
  currency = 'ZAR',
  text = true,
): EntryTable {
  const dec = (n: number, places = 2): Cell =>
    text ? n.toFixed(places) : Number(n.toFixed(places));
  const cash = (c: number | null | undefined): Cell => (text ? money(c) : moneyNumber(c));
  const header = [
    'Date',
    'Start',
    'End',
    'Minutes',
    'Hours',
    'Billable',
    'Location',
    'Agent',
    'Ticket',
    'Subject',
    'Company',
    'Requester',
    'Note',
    'Rounded minutes',
    'Business minutes',
    'After hours minutes',
    'Sunday and holiday minutes',
    'Billable hours',
    '% billable',
    'Billed hours*',
    'From block hours',
    `Hourly rate (${currency})`,
    `Amount (${currency})`,
    'Travel km',
    `Travel amount (${currency})`,
  ];
  const lines = rows.map((r) => [
    r.date,
    r.start,
    r.end,
    r.minutes,
    dec(r.minutes / 60),
    r.billable ? 'Yes' : 'No',
    r.onSite ? 'On-site' : 'Remote',
    r.agent,
    r.ticket,
    r.subject,
    r.company,
    r.requester,
    r.note,
    r.roundedMinutes ?? '',
    r.business ?? '',
    r.afterHours ?? '',
    r.sundayHoliday ?? '',
    r.payHours === undefined ? '' : dec(r.payHours),
    // Share of the rounded hours worked that is billable (a single entry is all or nothing).
    r.roundedMinutes === undefined ? '' : dec(r.billable ? 100 : 0, 0),
    r.billedHours === undefined ? '' : dec(r.billedHours),
    r.blockHours ? dec(r.blockHours) : '',
    cash(r.rateCents),
    cash(r.amountCents),
    r.travelKm ? dec(r.travelKm, 1) : '',
    cash(r.travelCents),
  ]);
  return { header, lines };
}

export function toCsv(rows: readonly TimeExportRow[], currency = 'ZAR'): string {
  const { header, lines } = entryTable(rows, currency);
  return (
    '\ufeff' +
    [header.join(','), ...lines.map((l) => l.map(csvField).join(','))].join('\r\n') +
    '\r\n'
  );
}

/** The customer-facing table: what was done and the hours billed, no internal notes. */
export function customerTable(
  rows: readonly TimeExportRow[],
  currency = 'ZAR',
  text = true,
): EntryTable {
  const dec = (n: number, places = 2): Cell =>
    text ? n.toFixed(places) : Number(n.toFixed(places));
  const cash = (c: number | null | undefined): Cell => (text ? money(c) : moneyNumber(c));
  const header = [
    'Date',
    'Ticket',
    'Subject',
    'Agent',
    'Location',
    'Billed hours*',
    'From block hours',
    `Amount (${currency})`,
    'Travel km',
    `Travel amount (${currency})`,
  ];
  const lines = rows
    // Travel is billed even when the time itself is covered by the agreement.
    .filter((r) => r.billable || r.travelKm)
    .map((r) => [
      r.date,
      r.ticket,
      r.subject,
      r.agent,
      r.onSite ? 'On-site' : 'Remote',
      dec(r.billable ? (r.billedHours ?? r.minutes / 60) : 0),
      r.blockHours ? dec(r.blockHours) : '',
      cash(r.amountCents),
      r.travelKm ? dec(r.travelKm, 1) : '',
      cash(r.travelCents),
    ]);
  return { header, lines };
}

/**
 * Time reports: totals per customer or per agent for a period, and the entries behind them
 * as CSV for hourly billing and payroll. A super admin sees all time; anyone else with
 * reports.view sees time on tickets in the teams they can report on. Days are counted in
 * the organisation's time zone, and an entry belongs to the day it started.
 */
@Injectable()
export class TimeReportService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private where(
    access: Access,
    f: TimeReportFilters,
    params: unknown[],
    ownUserId?: string,
  ): string {
    // Someone's own time is always theirs to see (their timesheet), on any ticket.
    const own = !!ownUserId && f.user === ownUserId;
    const param = (value: unknown): string => {
      params.push(value);
      return '$' + String(params.length);
    };
    const where = [
      // Cancelled tickets were logged by mistake or as tests, so their time never counts.
      "w.status <> 'cancelled'",
      `e.started_at >= (${param(f.from)}::date)::timestamp AT TIME ZONE o.time_zone`,
      `e.started_at < (${param(f.to)}::date + 1)::timestamp AT TIME ZONE o.time_zone`,
    ];
    if (!own && !access.organisationWide) {
      where.push(`w.team_node_id = ANY(${param(access.nodesWhere('reports.view'))}::uuid[])`);
    }
    // Time on a kind of ticket the person may not see stays out of their report.
    if (!own) where.push(kindCondition(access, 'see', params));
    if (f.company) where.push(`co.id = ${param(f.company)}`);
    if (f.user) where.push(`e.user_id = ${param(f.user)}`);
    if (f.billable !== undefined) where.push(`e.billable = ${param(f.billable)}`);
    return where.join(' AND ');
  }

  private static readonly FROM = `
    FROM time_entries e
    JOIN organisations o ON o.id = e.organisation_id
    JOIN work_items w ON w.id = e.work_item_id
    JOIN users u ON u.id = e.user_id
    LEFT JOIN requesters rq ON rq.id = w.requester_id
    LEFT JOIN tickets tk ON tk.work_item_id = w.id
    -- A project ticket's own company, else the requester's.
    LEFT JOIN companies co ON co.id = COALESCE(tk.company_id, rq.company_id)
    LEFT JOIN company_agreements ag ON ag.company_id = co.id`;

  /** Every entry in the filter, classified (rounded, split into groups, weighted). */
  private async detail(
    client: PoolClient,
    access: Access,
    f: TimeReportFilters,
    ownUserId?: string,
  ): Promise<{ rows: DetailRow[]; config: TimeConfig }> {
    const params: unknown[] = [];
    const where = this.where(access, f, params, ownUserId);
    const config = await loadTimeConfig(client);
    // Time drawn off a block-hours customer's blocks, oldest first (never narrowed by the
    // person or period, so a report agrees with the customer's balance).
    // (A timesheet has no money in it, so it skips this.)
    const { covered, billed } = ownUserId
      ? { covered: new Map<string, number>(), billed: new Map<string, number>() }
      : await blockLedger(client, config, f.company);
    // Rates are finance information: only people who manage customers see them or amounts.
    const canPrice = canSeePrices(access);
    // On their own timesheet people keep all their time, but not the details of a kind of
    // ticket the Visibility settings hide from them.
    const hidden = ownUserId && f.user === ownUserId;
    const maySee = hidden ? kindCondition(access, 'see', params) : 'TRUE';
    const shown = (expr: string) =>
      hidden ? `CASE WHEN ${maySee} THEN ${expr} ELSE '' END` : expr;
    const { rows } = await client.query<Omit<DetailRow, 'c' | 'settings'>>(
      `SELECT e.id, e.started_at AS "startedAt", e.ended_at AS "endedAt",
              e.duration_minutes AS minutes, e.billable, e.on_site AS "onSite",
              ${canPrice ? RATE_ON_THE_DAY : 'NULL::int'} AS "rateCents", e.travel_km::float8 AS "travelKm",
              u.id AS "userId", u.display_name AS agent,
              co.id AS "companyId", COALESCE(co.name::text, 'No company') AS "companyName",
              to_char(e.started_at AT TIME ZONE o.time_zone, 'YYYY-MM-DD') AS date,
              to_char(e.started_at AT TIME ZONE o.time_zone, 'HH24:MI') AS start,
              -- Overnight entries show the end date too, so the time reads correctly.
              CASE WHEN (e.ended_at AT TIME ZONE o.time_zone)::date
                        = (e.started_at AT TIME ZONE o.time_zone)::date
                   THEN to_char(e.ended_at AT TIME ZONE o.time_zone, 'HH24:MI')
                   ELSE to_char(e.ended_at AT TIME ZONE o.time_zone, 'YYYY-MM-DD HH24:MI')
              END AS "end",
              ${shown(`COALESCE((SELECT ${REFERENCE_SQL} FROM work_item_references r
                        WHERE r.work_item_id = w.id AND r.is_current), '')`)} AS ticket,
              ${shown('w.subject')} AS subject,
              ${shown("COALESCE(co.name::text, '')")} AS company,
              ${shown("COALESCE(rq.display_name, rq.email::text, '')")} AS requester,
              COALESCE(e.note, '') AS note
       ${TimeReportService.FROM}
       WHERE ${where}
       ORDER BY e.started_at, u.display_name`,
      params,
    );
    return {
      config,
      rows: rows.map((r) => {
        const start = new Date(r.startedAt).getTime();
        const { settings, ...c } = classifyDated(config, start, new Date(r.endedAt).getTime());
        return {
          ...r,
          kmCents: canPrice ? config.kmCentsOn(entryDate(config.cal, start)) : 0,
          blockMinutes: covered.get(r.id) ?? 0,
          // A closed month keeps the billed time it was frozen with.
          c: billed.has(r.id) ? { ...c, billWeighted: billed.get(r.id)! } : c,
          settings,
        };
      }),
    };
  }

  summary(s: ActiveSession, access: Access, f: TimeReportFilters): Promise<TimeReport> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await recordAudit(client, s.organisationId, {
        action: 'time_report.viewed',
        ...actorOf(s),
        details: { from: f.from, to: f.to, groupBy: f.groupBy },
      });
      const { rows: entries } = await this.detail(client, access, f);
      const byId = new Map<string, TimeReportRow>();
      for (const e of entries) {
        const [id, name] =
          f.groupBy === 'customer' ? [e.companyId, e.companyName] : [e.userId, e.agent];
        const key = id ?? 'none';
        let row = byId.get(key);
        if (!row) {
          row = { id, name, ...emptyTotals() };
          byId.set(key, row);
        }
        add(row, e);
      }
      const rows = [...byId.values()].sort(
        (a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name),
      );
      const total: TimeReport['total'] = { ...emptyTotals() };
      for (const r of rows) {
        total.entries += r.entries;
        total.minutes += r.minutes;
        total.billableMinutes += r.billableMinutes;
        total.onSiteMinutes += r.onSiteMinutes;
        total.roundedMinutes += r.roundedMinutes;
        total.billableRoundedMinutes += r.billableRoundedMinutes;
        total.payMinutes += r.payMinutes;
        total.billedMinutes += r.billedMinutes;
        total.business += r.business;
        total.afterHours += r.afterHours;
        total.sundayHoliday += r.sundayHoliday;
        total.blockMinutes += r.blockMinutes;
        total.amountCents += r.amountCents;
        total.travelKm = Math.round((total.travelKm + r.travelKm) * 10) / 10;
        total.travelCents += r.travelCents;
      }
      return { from: f.from, to: f.to, groupBy: f.groupBy, rows, total };
    });
  }

  entries(
    s: ActiveSession,
    access: Access,
    f: TimeReportFilters,
  ): Promise<{ rows: TimeExportRow[]; currency: string }> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await recordAudit(client, s.organisationId, {
        action: 'time_report.exported',
        ...actorOf(s),
        details: { from: f.from, to: f.to },
      });
      const { rows, config } = await this.detail(client, access, f);
      return { rows: rows.map(toExportRow), currency: config.raw.currency };
    });
  }

  /**
   * One person's entries for a timesheet. Anyone may read their own; someone else's follows
   * the same reporting rights as the time report.
   */
  async timesheet(
    s: ActiveSession,
    access: Access,
    f: TimeReportFilters,
  ): Promise<{ rows: DetailRow[]; config: TimeConfig }> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      if (f.user !== s.userId) {
        await recordAudit(client, s.organisationId, {
          action: 'timesheet.viewed',
          ...actorOf(s),
          details: { from: f.from, to: f.to, user: f.user ?? null },
        });
      }
      return this.detail(client, access, f, s.userId);
    });
  }
}

/** A time entry with its classification. */
export interface DetailRow extends TimeExportRow {
  id: string;
  startedAt: Date;
  endedAt: Date;
  userId: string;
  companyId: string | null;
  companyName: string;
  c: ClassifiedEntry;
  /** Rounding and multipliers in force on the day the entry started. */
  settings: ClassifySettings;
  /** Price per km on that day, in cents. */
  kmCents: number;
  /** Billed minutes taken off the customer's blocks of hours. */
  blockMinutes: number;
}

/** The customer's hourly rate on the day the work started (company_rates when it is dated). */
const RATE_ON_THE_DAY = `CASE WHEN EXISTS (SELECT 1 FROM company_rates cr WHERE cr.company_id = co.id)
  THEN (SELECT cr.hourly_rate_cents FROM company_rates cr
        WHERE cr.company_id = co.id
          AND cr.effective_from <= (e.started_at AT TIME ZONE o.time_zone)::date
        ORDER BY cr.effective_from DESC LIMIT 1)
  ELSE ag.hourly_rate_cents END`;

function emptyTotals() {
  return {
    entries: 0,
    minutes: 0,
    billableMinutes: 0,
    onSiteMinutes: 0,
    roundedMinutes: 0,
    billableRoundedMinutes: 0,
    payMinutes: 0,
    billedMinutes: 0,
    business: 0,
    afterHours: 0,
    sundayHoliday: 0,
    blockMinutes: 0,
    amountCents: 0,
    travelKm: 0,
    travelCents: 0,
  };
}

function add(t: ReturnType<typeof emptyTotals>, e: DetailRow): void {
  t.entries += 1;
  t.minutes += e.minutes;
  if (e.billable) t.billableMinutes += e.minutes;
  if (e.onSite) t.onSiteMinutes += e.minutes;
  t.roundedMinutes += e.c.roundedMinutes;
  if (e.billable) t.billableRoundedMinutes += e.c.roundedMinutes;
  t.payMinutes += e.c.payWeighted;
  // Billed time is billable time only, worked hours times the group multipliers.
  // Hours covered by prepaid blocks are not invoiced again, so they come off billed time.
  if (e.billable) t.billedMinutes += Math.max(0, e.c.billWeighted - e.blockMinutes);
  const g: GroupMinutes = e.c.rounded;
  t.business += g.business;
  t.afterHours += g.afterHours;
  t.sundayHoliday += g.sundayHoliday;
  t.blockMinutes += e.blockMinutes;
  t.amountCents += amountOf(e);
  t.travelKm = Math.round((t.travelKm + (e.travelKm ?? 0)) * 10) / 10;
  t.travelCents += travelOf(e);
}

/** Billed hours times the customer's hourly rate, in whole cents. */
function amountOf(e: DetailRow): number {
  const charged = Math.max(0, e.c.billWeighted - e.blockMinutes);
  return e.billable && e.rateCents ? Math.round((charged / 60) * e.rateCents) : 0;
}

/** Kilometres times the price per km, in whole cents. */
function travelOf(e: DetailRow): number {
  return e.travelKm ? Math.round(e.travelKm * e.kmCents) : 0;
}

export function toExportRow(e: DetailRow): TimeExportRow {
  return {
    date: e.date,
    start: e.start,
    end: e.end,
    minutes: e.minutes,
    billable: e.billable,
    onSite: e.onSite,
    agent: e.agent,
    ticket: e.ticket,
    subject: e.subject,
    company: e.company,
    requester: e.requester,
    note: e.note,
    roundedMinutes: e.c.roundedMinutes,
    business: e.c.rounded.business,
    afterHours: e.c.rounded.afterHours,
    sundayHoliday: e.c.rounded.sundayHoliday,
    payHours: e.c.payWeighted / 60,
    billedHours: e.billable ? Math.max(0, e.c.billWeighted - e.blockMinutes) / 60 : 0,
    blockHours: e.blockMinutes / 60,
    rateCents: e.rateCents ?? null,
    amountCents: amountOf(e),
    travelKm: e.travelKm ?? 0,
    travelCents: travelOf(e),
  };
}

export function toCustomerCsv(rows: readonly TimeExportRow[], currency = 'ZAR'): string {
  const { header, lines } = customerTable(rows, currency);
  return (
    '\ufeff' +
    [header.join(','), ...lines.map((l) => l.map(csvField).join(','))].join('\r\n') +
    '\r\n'
  );
}
