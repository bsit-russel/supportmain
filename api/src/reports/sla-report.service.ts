import { Inject, Injectable } from '@nestjs/common';
import type { SlaBreach, SlaClockCounts, SlaReport, SlaReportGroup } from '@supportmain/shared';
import type { Pool } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { REFERENCE_SQL } from '../tickets/references';
import { kindCondition } from '../tickets/tickets.service';
import { csvField, type EntryTable } from './time-report.service';

export interface SlaReportFilters {
  /** First and last day, inclusive, in the organisation's time zone; tickets are counted by the day they were created. */
  from: string;
  to: string;
  company?: string;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  /** A team, department or division; everything below it counts too. */
  team?: string;
}

type Verdict = 'met' | 'breached' | 'pending';

/** One ticket's SLA, as read from the database. */
export interface SlaRow {
  id: string;
  ticket: string;
  subject: string;
  companyId: string | null;
  company: string;
  priority: string;
  teamId: string | null;
  team: string;
  assignee: string;
  responseTarget: number;
  resolutionTarget: number;
  response: Verdict;
  resolution: Verdict;
  /** The clock has finished (so its used time is final). */
  responseDone: boolean;
  resolutionDone: boolean;
  responseUsedMs: number;
  resolutionUsedMs: number;
}

const PRIORITIES = ['urgent', 'high', 'medium', 'low'];
const MINUTE = 60_000;

const counts = (): SlaClockCounts => ({ met: 0, breached: 0, pending: 0 });

function group(id: string | null, name: string, rows: readonly SlaRow[]): SlaReportGroup {
  const response = counts();
  const resolution = counts();
  let responseSum = 0;
  let responseN = 0;
  let resolutionSum = 0;
  let resolutionN = 0;
  for (const r of rows) {
    response[r.response] += 1;
    resolution[r.resolution] += 1;
    if (r.responseDone) {
      responseSum += r.responseUsedMs;
      responseN += 1;
    }
    if (r.resolutionDone) {
      resolutionSum += r.resolutionUsedMs;
      resolutionN += 1;
    }
  }
  return {
    id,
    name,
    tickets: rows.length,
    response,
    resolution,
    avgResponseMinutes: responseN ? Math.round(responseSum / responseN / MINUTE) : null,
    avgResolutionMinutes: resolutionN ? Math.round(resolutionSum / resolutionN / MINUTE) : null,
  };
}

function groupBy(
  rows: readonly SlaRow[],
  key: (r: SlaRow) => [string | null, string],
): SlaReportGroup[] {
  const by = new Map<string, { id: string | null; name: string; rows: SlaRow[] }>();
  for (const r of rows) {
    const [id, name] = key(r);
    const k = id ?? `none:${name}`;
    const g = by.get(k) ?? { id, name, rows: [] };
    g.rows.push(r);
    by.set(k, g);
  }
  return [...by.values()]
    .map((g) => group(g.id, g.name, g.rows))
    .sort((a, b) => b.tickets - a.tickets || a.name.localeCompare(b.name));
}

/** Turns ticket rows into the report (pure, so it is tested without a database). */
export function buildSlaReport(rows: readonly SlaRow[], from: string, to: string): SlaReport {
  const breaches: SlaBreach[] = [];
  for (const r of rows) {
    for (const clock of ['response', 'resolution'] as const) {
      if (r[clock] !== 'breached') continue;
      const target = clock === 'response' ? r.responseTarget : r.resolutionTarget;
      const done = clock === 'response' ? r.responseDone : r.resolutionDone;
      // An open clock's used time is only as fresh as the ticket's last change, so it isn't shown.
      const used = done
        ? Math.round((clock === 'response' ? r.responseUsedMs : r.resolutionUsedMs) / MINUTE)
        : null;
      breaches.push({
        ticketId: r.id,
        ticket: r.ticket,
        subject: r.subject,
        company: r.company,
        priority: r.priority,
        team: r.team,
        assignee: r.assignee,
        clock,
        targetMinutes: target,
        usedMinutes: used,
        overByMinutes: used === null ? null : Math.max(0, used - target),
      });
    }
  }
  const byPriority = PRIORITIES.map((p) =>
    group(
      p,
      p[0]!.toUpperCase() + p.slice(1),
      rows.filter((r) => r.priority === p),
    ),
  ).filter((g) => g.tickets > 0);
  return {
    from,
    to,
    total: group(null, 'All tickets', rows),
    byPriority,
    byCustomer: groupBy(rows, (r) => [r.companyId, r.company]),
    byTeam: groupBy(rows, (r) => [r.teamId, r.team]),
    breaches,
  };
}

const percent = (c: SlaClockCounts): string => {
  const judged = c.met + c.breached;
  return judged ? ((c.met / judged) * 100).toFixed(1) : '';
};

/** The summary as one table: a section column, then one line per group. */
export function summaryTable(report: SlaReport): EntryTable {
  const header = [
    'Section',
    'Name',
    'Tickets',
    'First response met',
    'First response breached',
    'First response pending',
    'First response met %',
    'Resolution met',
    'Resolution breached',
    'Resolution pending',
    'Resolution met %',
    'Average first response (business minutes)',
    'Average resolution (business minutes)',
  ];
  const line = (section: string, g: SlaReportGroup) => [
    section,
    g.name,
    g.tickets,
    g.response.met,
    g.response.breached,
    g.response.pending,
    percent(g.response),
    g.resolution.met,
    g.resolution.breached,
    g.resolution.pending,
    percent(g.resolution),
    g.avgResponseMinutes ?? '',
    g.avgResolutionMinutes ?? '',
  ];
  return {
    header,
    lines: [
      line('Total', report.total),
      ...report.byPriority.map((g) => line('Priority', g)),
      ...report.byCustomer.map((g) => line('Customer', g)),
      ...report.byTeam.map((g) => line('Team', g)),
    ],
  };
}

export function breachTable(report: SlaReport): EntryTable {
  return {
    header: [
      'Ticket',
      'Subject',
      'Customer',
      'Priority',
      'Team',
      'Assignee',
      'Clock',
      'Target (business minutes)',
      'Used (business minutes)',
      'Over by (business minutes)',
      'Still open',
    ],
    lines: report.breaches.map((b) => [
      b.ticket,
      b.subject,
      b.company,
      b.priority,
      b.team,
      b.assignee,
      b.clock === 'response' ? 'First response' : 'Resolution',
      b.targetMinutes,
      b.usedMinutes ?? '',
      b.overByMinutes ?? '',
      b.overByMinutes === null ? 'Yes' : 'No',
    ]),
  };
}

export function tableCsv(table: EntryTable): string {
  return (
    '\ufeff' +
    [table.header.join(','), ...table.lines.map((l) => l.map(csvField).join(','))].join('\r\n') +
    '\r\n'
  );
}

/**
 * SLA compliance for service tickets created in a period: how many
 * first responses and resolutions met their target, breached it, or are still running, by
 * priority, customer and team, with the breached tickets listed. Paused time never counts
 * (the clocks only run while a ticket is New or In progress, inside the customer's hours). A
 * super admin sees every ticket; anyone else with reports.view sees the teams they can report
 * on and only the kinds of ticket the Visibility table lets them see.
 */
@Injectable()
export class SlaReportService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  report(
    s: ActiveSession,
    access: Access,
    f: SlaReportFilters,
    action: 'sla_report.viewed' | 'sla_report.exported' = 'sla_report.viewed',
  ): Promise<SlaReport> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await recordAudit(client, s.organisationId, {
        action,
        ...actorOf(s),
        details: { from: f.from, to: f.to },
      });
      const params: unknown[] = [];
      const param = (value: unknown): string => {
        params.push(value);
        return '$' + String(params.length);
      };
      const where = [
        "w.status::text NOT IN ('cancelled', 'merged')",
        "tk.kind = 'service'",
        `w.created_at >= (${param(f.from)}::date)::timestamp AT TIME ZONE o.time_zone`,
        `w.created_at < (${param(f.to)}::date + 1)::timestamp AT TIME ZONE o.time_zone`,
      ];
      if (!access.organisationWide) {
        where.push(`w.team_node_id = ANY(${param(access.nodesWhere('reports.view'))}::uuid[])`);
      }
      where.push(kindCondition(access, 'see', params));
      if (f.company) where.push(`co.id = ${param(f.company)}`);
      if (f.priority) where.push(`w.priority::text = ${param(f.priority)}`);
      if (f.team) {
        where.push(`w.team_node_id IN (
          WITH RECURSIVE below AS (
            SELECT id FROM tree_nodes WHERE id = ${param(f.team)}
            UNION ALL SELECT n.id FROM tree_nodes n JOIN below b ON n.parent_id = b.id
          ) SELECT id FROM below)`);
      }
      const verdict = (clock: 'response' | 'resolution') => `CASE
          WHEN sla.${clock}_breached IS TRUE THEN 'breached'
          WHEN sla.${clock}_breached IS FALSE THEN 'met'
          WHEN sla.${clock}_due_at IS NOT NULL AND sla.${clock}_due_at < now() THEN 'breached'
          ELSE 'pending' END`;
      const { rows } = await client.query<SlaRow>(
        `SELECT w.id,
                COALESCE((SELECT ${REFERENCE_SQL} FROM work_item_references r
                          WHERE r.work_item_id = w.id AND r.is_current), '') AS ticket,
                w.subject, co.id AS "companyId", COALESCE(co.name::text, 'No company') AS company,
                w.priority::text AS priority, w.team_node_id AS "teamId",
                COALESCE(tn.name, 'No team') AS team,
                COALESCE(au.display_name, 'Unassigned') AS assignee,
                sla.response_minutes AS "responseTarget",
                sla.resolution_minutes AS "resolutionTarget",
                ${verdict('response')} AS response, ${verdict('resolution')} AS resolution,
                (sla.response_breached IS NOT NULL) AS "responseDone",
                (sla.resolution_breached IS NOT NULL) AS "resolutionDone",
                sla.response_used_ms::float8 AS "responseUsedMs",
                sla.resolution_used_ms::float8 AS "resolutionUsedMs"
         FROM work_items w
         JOIN organisations o ON o.id = w.organisation_id
         JOIN tickets tk ON tk.work_item_id = w.id
         JOIN ticket_sla sla ON sla.work_item_id = w.id
         LEFT JOIN requesters rq ON rq.id = w.requester_id
         LEFT JOIN companies co ON co.id = COALESCE(tk.company_id, rq.company_id)
         LEFT JOIN tree_nodes tn ON tn.id = w.team_node_id
         LEFT JOIN users au ON au.id = w.assignee_user_id
         WHERE ${where.join(' AND ')}
         ORDER BY w.created_at DESC, w.id`,
        params,
      );
      return buildSlaReport(rows, f.from, f.to);
    });
  }
}
