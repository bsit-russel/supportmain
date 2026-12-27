import type { SlaClockKind, SlaRecipient, WorkItemPriority } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import { holidayLookup, loadHolidayEdits, loadTimeSettings } from '../timesheets/config';
import {
  ALWAYS,
  MINUTE,
  WEEKDAYS_8_TO_5,
  addMs,
  elapsedMs,
  type SlaCalendar,
  type Week,
} from './calendar-math';

/**
 * The SLA clock. Service tickets only.
 *
 * - A ticket has two clocks, first response and resolution, each counted in minutes of
 *   business hours (or round the clock for customers on a 24/7 policy).
 * - A clock runs only while the ticket is New, In progress or Reopened (a reopened ticket
 *   carries on from the time already used; the time it spent closed never counts). It pauses on Awaiting reply and
 *   On hold, and stops when the ticket is resolved, closed or cancelled.
 * - What ran is kept as a list of runs (`ticket_sla_runs`). Everything else is worked out from
 *   those runs and the current policy, so a changed priority, company, policy or calendar
 *   just recalculates: time already used is kept and the new targets apply from creation.
 * - The due and warning times are stored as instants so the worker only compares them with now.
 */

export const PRIORITIES: readonly WorkItemPriority[] = ['urgent', 'high', 'medium', 'low'];

/** Starting targets in minutes of clock time, all editable by an admin. */
export const DEFAULT_TARGETS: Record<WorkItemPriority, { response: number; resolution: number }> = {
  urgent: { response: 60, resolution: 4 * 60 },
  high: { response: 2 * 60, resolution: 8 * 60 },
  medium: { response: 4 * 60, resolution: 16 * 60 },
  low: { response: 8 * 60, resolution: 40 * 60 },
};

export const DEFAULT_AMBER = 80;
export const DEFAULT_RED = 90;
export const DEFAULT_AMBER_NOTIFY: SlaRecipient[] = ['assignee', 'team_lead'];
export const DEFAULT_RED_NOTIFY: SlaRecipient[] = ['assignee', 'team_lead', 'manager'];
export const DEFAULT_BREACH_NOTIFY: SlaRecipient[] = ['assignee', 'team_lead', 'manager'];
export const RECIPIENTS: readonly SlaRecipient[] = [
  'assignee',
  'team_lead',
  'manager',
  'executive',
  'coordinator',
];

/** Statuses in which the clock runs. */
export const RUNNING_STATUSES = ['new', 'open', 'reopened'];
const FINISHED_STATUSES = ['resolved', 'closed_no_response', 'merged'];

/** Creates the organisation's default targets, hours and warning settings if they are missing. */
export async function ensureDefaults(client: PoolClient, organisationId: string): Promise<void> {
  for (const priority of PRIORITIES) {
    const d = DEFAULT_TARGETS[priority];
    await client.query(
      `INSERT INTO sla_targets (organisation_id, company_id, priority, response_minutes,
                                resolution_minutes, clock)
       VALUES ($1, NULL, $2, $3, $4, 'hours') ON CONFLICT DO NOTHING`,
      [organisationId, priority, d.response, d.resolution],
    );
  }
  await client.query(
    `INSERT INTO sla_calendars (organisation_id, company_id, week, skip_holidays)
     VALUES ($1, NULL, $2, true) ON CONFLICT DO NOTHING`,
    [organisationId, JSON.stringify(WEEKDAYS_8_TO_5)],
  );
  await client.query(
    `INSERT INTO sla_settings (organisation_id, amber_percent, red_percent, amber_notify,
                               red_notify, breach_notify)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [
      organisationId,
      DEFAULT_AMBER,
      DEFAULT_RED,
      DEFAULT_AMBER_NOTIFY,
      DEFAULT_RED_NOTIFY,
      DEFAULT_BREACH_NOTIFY,
    ],
  );
}

interface TargetRow {
  company_id: string | null;
  priority: WorkItemPriority;
  response_minutes: number;
  resolution_minutes: number;
  clock: SlaClockKind;
}

export interface Policy {
  responseMinutes: number;
  resolutionMinutes: number;
  clock: SlaClockKind;
  calendar: SlaCalendar;
  amberPercent: number;
  redPercent: number;
}

/** The policy that applies to a priority for a company (or none): its override, else the default. */
export async function loadPolicy(
  client: PoolClient,
  organisationId: string,
  companyId: string | null,
  priority: WorkItemPriority,
  timeZone: string,
): Promise<Policy> {
  const find = () =>
    client.query<TargetRow>(
      `SELECT company_id, priority, response_minutes, resolution_minutes, clock FROM sla_targets
       WHERE priority = $1 AND (company_id IS NULL OR company_id = $2)`,
      [priority, companyId],
    );
  let targets = await find();
  if (!targets.rows.some((r) => r.company_id === null)) {
    // First use in this organisation: create its defaults.
    await ensureDefaults(client, organisationId);
    targets = await find();
  }
  const target =
    targets.rows.find((r) => r.company_id !== null) ??
    targets.rows.find((r) => r.company_id === null)!;
  const cals = await client.query<{
    company_id: string | null;
    week: Week;
    skip_holidays: boolean;
  }>(
    `SELECT company_id, week, skip_holidays FROM sla_calendars
     WHERE company_id IS NULL OR company_id = $1`,
    [companyId],
  );
  const cal =
    cals.rows.find((r) => r.company_id !== null) ?? cals.rows.find((r) => r.company_id === null)!;
  const isHoliday = holidayLookup(
    (await loadTimeSettings(client)).zaHolidays,
    await loadHolidayEdits(client),
  );
  const settings = await client.query<{ amber_percent: number; red_percent: number }>(
    'SELECT amber_percent, red_percent FROM sla_settings',
  );
  const calendar: SlaCalendar =
    target.clock === 'always'
      ? { timeZone, week: ALWAYS, skipHolidays: false }
      : { timeZone, week: cal.week, skipHolidays: cal.skip_holidays, isHoliday };
  return {
    responseMinutes: target.response_minutes,
    resolutionMinutes: target.resolution_minutes,
    clock: target.clock,
    calendar,
    amberPercent: settings.rows[0]!.amber_percent,
    redPercent: settings.rows[0]!.red_percent,
  };
}

export interface Run {
  start: number;
  /** Null while the clock is still running. */
  end: number | null;
}

/** Business milliseconds used by the runs, optionally ignoring anything after `clip`. */
export function usedMs(runs: readonly Run[], cal: SlaCalendar, now: number, clip?: number): number {
  let total = 0;
  for (const r of runs) {
    const end = Math.min(r.end ?? now, clip ?? Infinity);
    total += elapsedMs(cal, r.start, end);
  }
  return total;
}

/**
 * The instant at which the runs have used `threshold` milliseconds of business time: in the
 * past if already reached, in the future if the clock is running and will get there, or null
 * if the clock is paused short of it.
 */
export function instantAtUsed(
  runs: readonly Run[],
  cal: SlaCalendar,
  now: number,
  threshold: number,
  clip?: number,
): number | null {
  let used = 0;
  for (const r of runs) {
    const end = Math.min(r.end ?? now, clip ?? Infinity);
    const seg = elapsedMs(cal, r.start, end);
    if (used + seg >= threshold) return addMs(cal, r.start, threshold - used);
    used += seg;
  }
  const open = runs.some((r) => r.end === null);
  if (!open || (clip !== undefined && clip <= now)) return null;
  return addMs(cal, now, threshold - used);
}

export interface ClockResult {
  usedMs: number;
  amberAt: number | null;
  redAt: number | null;
  dueAt: number | null;
  /** Finished clocks only: whether the target was missed. */
  breached: boolean | null;
}

/** Works out one clock (response or resolution) from the runs and the policy. */
export function workOutClock(
  runs: readonly Run[],
  cal: SlaCalendar,
  now: number,
  targetMinutes: number,
  amberPercent: number,
  redPercent: number,
  finishedAt?: number,
): ClockResult {
  const target = targetMinutes * MINUTE;
  const used = usedMs(runs, cal, now, finishedAt);
  if (finishedAt !== undefined) {
    return { usedMs: used, amberAt: null, redAt: null, dueAt: null, breached: used > target };
  }
  return {
    usedMs: used,
    amberAt: instantAtUsed(runs, cal, now, (target * amberPercent) / 100),
    redAt: instantAtUsed(runs, cal, now, (target * redPercent) / 100),
    dueAt: instantAtUsed(runs, cal, now, target),
    breached: null,
  };
}

interface Facts {
  status: string;
  priority: WorkItemPriority;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  kind: 'service' | 'project';
  company_id: string | null;
  time_zone: string;
}

const date = (ms: number | null) => (ms === null ? null : new Date(ms));

/**
 * Brings a ticket's SLA up to date after anything that can affect it: it was created, its
 * status, priority or requester changed, or a reply was sent. Safe to call as often as
 * wanted. Project tickets, cancelled tickets and old closed tickets have no SLA.
 */
export async function syncTicketSla(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  now: Date = new Date(),
): Promise<void> {
  const nowMs = now.getTime();
  // One change at a time per ticket: user edits already hold this lock, so the worker waits.
  await client.query('SELECT 1 FROM work_items WHERE id = $1 FOR UPDATE', [workItemId]);
  const facts = (
    await client.query<Facts>(
      `SELECT w.status, w.priority, w.created_at, w.updated_at, w.closed_at, t.kind,
              COALESCE(t.company_id, rq.company_id) AS company_id, o.time_zone
       FROM work_items w
       JOIN tickets t ON t.work_item_id = w.id
       JOIN organisations o ON o.id = w.organisation_id
       LEFT JOIN requesters rq ON rq.id = w.requester_id
       WHERE w.id = $1`,
      [workItemId],
    )
  ).rows[0];
  if (!facts) return;
  const existing = (
    await client.query<{
      response_stage: number;
      resolution_stage: number;
      response_breached: boolean | null;
      first_response_at: Date | null;
    }>(
      `SELECT response_stage, resolution_stage, response_breached, first_response_at
       FROM ticket_sla WHERE work_item_id = $1`,
      [workItemId],
    )
  ).rows[0];

  const finished = FINISHED_STATUSES.includes(facts.status);
  if (facts.kind !== 'service' || facts.status === 'cancelled' || (finished && !existing)) {
    await client.query('DELETE FROM ticket_sla WHERE work_item_id = $1', [workItemId]);
    await client.query('DELETE FROM ticket_sla_runs WHERE work_item_id = $1', [workItemId]);
    return;
  }

  // Keep the list of runs in step with the status.
  const running = RUNNING_STATUSES.includes(facts.status);
  const open = await client.query<{ id: string }>(
    'SELECT id FROM ticket_sla_runs WHERE work_item_id = $1 AND ended_at IS NULL',
    [workItemId],
  );
  if (running && open.rows.length === 0) {
    const any = await client.query(
      'SELECT 1 FROM ticket_sla_runs WHERE work_item_id = $1 LIMIT 1',
      [workItemId],
    );
    // A ticket's first run starts when it was created (which also covers tickets that
    // existed before SLAs did); later runs start now.
    await client.query(
      `INSERT INTO ticket_sla_runs (organisation_id, work_item_id, started_at) VALUES ($1, $2, $3)`,
      // A reopened ticket with no record (closed before SLAs) starts now, not at creation,
      // so the time it sat closed isn't counted.
      [
        organisationId,
        workItemId,
        any.rows.length === 0 && facts.status !== 'reopened' ? facts.created_at : now,
      ],
    );
  } else if (!running && open.rows.length > 0) {
    await client.query(
      `UPDATE ticket_sla_runs SET ended_at = GREATEST(started_at, $2) WHERE id = $1`,
      [open.rows[0]!.id, now],
    );
  } else if (!running) {
    const any = await client.query(
      'SELECT 1 FROM ticket_sla_runs WHERE work_item_id = $1 LIMIT 1',
      [workItemId],
    );
    if (any.rows.length === 0) {
      // An open ticket from before SLAs, waiting on someone: it ran until it was last touched.
      await client.query(
        `INSERT INTO ticket_sla_runs (organisation_id, work_item_id, started_at, ended_at)
         VALUES ($1, $2, $3, $4)`,
        [organisationId, workItemId, facts.created_at, facts.updated_at],
      );
    }
  }
  const runs = (
    await client.query<{ started_at: Date; ended_at: Date | null }>(
      'SELECT started_at, ended_at FROM ticket_sla_runs WHERE work_item_id = $1 ORDER BY started_at',
      [workItemId],
    )
  ).rows.map((r) => ({ start: r.started_at.getTime(), end: r.ended_at?.getTime() ?? null }));

  const policy = await loadPolicy(
    client,
    organisationId,
    facts.company_id,
    facts.priority,
    facts.time_zone,
  );

  // The first answer to the customer: the first public reply by an agent, or the automatic
  // answer that went out with their ticket number, or, if
  // the ticket closed without either, the moment it closed.
  const reply = await client.query<{ first: Date | null }>(
    `SELECT least(
       (SELECT min(created_at) FROM messages
        WHERE work_item_id = $1 AND kind = 'reply' AND author_user_id IS NOT NULL),
       (SELECT min(created_at) FROM mail_messages
        WHERE work_item_id = $1 AND direction = 'out' AND kind = 'auto_reply')) AS first`,
    [workItemId],
  );
  // A ticket that closed unanswered and was reopened keeps the response it was judged on.
  const firstResponse =
    reply.rows[0]?.first?.getTime() ??
    existing?.first_response_at?.getTime() ??
    (finished ? facts.closed_at?.getTime() : undefined);

  const response = workOutClock(
    runs,
    policy.calendar,
    nowMs,
    policy.responseMinutes,
    policy.amberPercent,
    policy.redPercent,
    firstResponse,
  );
  // How the first response went is history: later policy changes don't rewrite it.
  if (firstResponse !== undefined && existing?.response_breached != null) {
    response.breached = existing.response_breached;
  }
  const resolution = workOutClock(
    runs,
    policy.calendar,
    nowMs,
    policy.resolutionMinutes,
    policy.amberPercent,
    policy.redPercent,
    finished ? (facts.closed_at?.getTime() ?? nowMs) : undefined,
  );

  // Warnings already sent stay sent, unless a change moved the time past them again. A ticket
  // that is new to the SLA starts quiet: no alerts for time it used up before. The database
  // keeps the lower of what it has and what has really passed (LEAST), so a warning the worker
  // claimed a moment ago is never taken back.
  const passed = (c: ClockResult) =>
    [c.amberAt, c.redAt, c.dueAt].filter((t) => t !== null && t <= nowMs).length;
  const fresh = !existing && nowMs - facts.created_at.getTime() > 2 * MINUTE;
  const responseDone = firstResponse !== undefined;
  const startStage = (c: ClockResult, done: boolean) => (done ? 3 : fresh ? passed(c) : 0);

  await client.query(
    `INSERT INTO ticket_sla (organisation_id, work_item_id, response_minutes, resolution_minutes,
        always, first_response_at, response_amber_at, response_red_at, response_due_at,
        resolution_amber_at, resolution_red_at, resolution_due_at, response_stage,
        resolution_stage, response_breached, resolution_breached, response_used_ms,
        resolution_used_ms, stale, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
             false, now())
     ON CONFLICT (organisation_id, work_item_id) DO UPDATE SET
        response_minutes = EXCLUDED.response_minutes,
        resolution_minutes = EXCLUDED.resolution_minutes, always = EXCLUDED.always,
        first_response_at = EXCLUDED.first_response_at,
        response_amber_at = EXCLUDED.response_amber_at, response_red_at = EXCLUDED.response_red_at,
        response_due_at = EXCLUDED.response_due_at,
        resolution_amber_at = EXCLUDED.resolution_amber_at,
        resolution_red_at = EXCLUDED.resolution_red_at,
        resolution_due_at = EXCLUDED.resolution_due_at,
        response_stage = CASE WHEN $19::boolean THEN 3
                              ELSE LEAST(ticket_sla.response_stage, $20::int) END,
        resolution_stage = CASE WHEN $21::boolean THEN 3
                                ELSE LEAST(ticket_sla.resolution_stage, $22::int) END,
        response_breached = EXCLUDED.response_breached,
        resolution_breached = EXCLUDED.resolution_breached,
        response_used_ms = EXCLUDED.response_used_ms,
        resolution_used_ms = EXCLUDED.resolution_used_ms, stale = false, updated_at = now()`,
    [
      organisationId,
      workItemId,
      policy.responseMinutes,
      policy.resolutionMinutes,
      policy.clock === 'always',
      date(firstResponse ?? null),
      date(response.amberAt),
      date(response.redAt),
      date(response.dueAt),
      date(resolution.amberAt),
      date(resolution.redAt),
      date(resolution.dueAt),
      startStage(response, responseDone),
      startStage(resolution, finished),
      response.breached,
      resolution.breached,
      Math.round(response.usedMs),
      Math.round(resolution.usedMs),
      responseDone,
      passed(response),
      finished,
      passed(resolution),
    ],
  );

  // A service ticket's due time is its SLA resolution time (a paused clock shows when it
  // would fall due if it started again now).
  if (!finished) {
    const projected =
      resolution.dueAt ??
      addMs(
        policy.calendar,
        nowMs,
        Math.max(0, policy.resolutionMinutes * MINUTE - resolution.usedMs),
      );
    await client.query('UPDATE work_items SET due_at = $2 WHERE id = $1', [
      workItemId,
      date(projected),
    ]);
  }
}

/**
 * Marks the open tickets of some customers' contacts for working out again, after a contact
 * moves to another company (the company decides which SLA applies). The worker does the rest.
 */
export async function markRequesterTicketsStale(
  client: PoolClient,
  requesterIds: readonly string[],
): Promise<void> {
  if (requesterIds.length === 0) return;
  await client.query(
    `UPDATE ticket_sla SET stale = true
     WHERE resolution_breached IS NULL AND work_item_id IN (
       SELECT id FROM work_items WHERE requester_id = ANY($1::uuid[]))`,
    [requesterIds],
  );
}
