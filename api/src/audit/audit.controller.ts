import { BadRequestException, Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import type { AuditEntry, AuditGroup, AuditPage } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { actorOf, recordAudit } from './audit';
import { deletedUsers, hideRates, maskValue } from './mask';

const PAGE_SIZE = 50;

/** Each filter group's actions, as SQL LIKE patterns. */
const GROUPS: Record<AuditGroup, string[]> = {
  sign_in: ['sign\\_in.%', 'sign\\_out', 'session.%', 'sessions.%'],
  mfa: ['mfa.%', 'password.%'],
  people: ['user.%', 'invitation.%', 'global\\_admin.%', 'role.%', 'membership.%'],
  tree: ['node.%'],
  view_as: ['view\\_as.%'],
  personal_data: [
    'people.viewed',
    'teams.viewed',
    'audit.viewed',
    'tickets.listed',
    'ticket.viewed',
    'ticket.cancelled',
    'ticket.report\\_exported',
    'ticket.billing\\_exported',
    'tickets.bulk\\_assigned',
    'attachment.downloaded',
    'attachment.previewed',
    'attachment.zipped',
    'time_report.viewed',
    'time_report.exported',
    'timesheet.viewed',
    'timesheet.exported',
    'customers.viewed',
    'finance.%',
    'sla\\_report.viewed',
    'sla\\_report.exported',
    'tasks.viewed',
    'company.%',
    'company\\_domain.%',
    'contact.%',
  ],
  setup: [
    'setup.%',
    'idle\\_timeout.%',
    'visibility.%',
    'tree\\_settings.%',
    'ticket\\_type.%',
    'time\\_settings.%',
    'holiday.%',
    'canned\\_response.%',
  ],
};

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const filters = z.object({
  group: z.enum(Object.keys(GROUPS) as [AuditGroup, ...AuditGroup[]]).optional(),
  person: uuid.optional(),
  /** Exact actions, comma-separated (the web app turns typed text into these). */
  actions: z
    .string()
    .regex(/^[a-z_.]+(,[a-z_.]+)*$/)
    .max(2000)
    .optional(),
  /** Part of a name or email address: matches who did it, who it was done to, or the address tried. */
  personText: z.string().trim().min(1).max(100).optional(),
  from: date.optional(),
  to: date.optional(),
  before: z
    .string()
    .regex(/^[0-9T:.+\-Z ]+\|[0-9a-f-]{36}$/i)
    .optional(),
  /** The Home dashboard's small log panel: its views are recorded at most once an hour. */
  home: z.literal('true').optional(),
});

interface Row {
  id: string;
  occurred_at: Date;
  /** occurred_at to the microsecond, for the next-page cursor (a Date keeps only milliseconds). */
  cursor_at: string;
  action: AuditEntry['action'];
  actor_id: string | null;
  actor_name: string | null;
  real_actor_id: string | null;
  real_actor_name: string | null;
  target_type: string | null;
  target_id: string | null;
  target_name: string | null;
  details: Record<string, unknown>;
  ip_address: string | null;
}

function toEntry(row: Row): AuditEntry {
  return {
    id: row.id,
    occurredAt: row.occurred_at.toISOString(),
    action: row.action,
    actor: row.actor_id ? { id: row.actor_id, displayName: row.actor_name } : null,
    realActor: row.real_actor_id
      ? { id: row.real_actor_id, displayName: row.real_actor_name }
      : null,
    target:
      row.target_type && row.target_id
        ? { type: row.target_type, id: row.target_id, name: row.target_name }
        : null,
    details: row.details,
    ipAddress: row.ip_address,
  };
}

/**
 * The audit log, newest first, 50 at a time. Super admins see everything; managers see
 * entries about their own branch (done by or to someone who works there, or about its teams
 * and tickets), in full.
 */
@Controller('admin/audit')
@UseGuards(SignedInGuard, PermissionGuard)
export class AuditController {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  @Get()
  @RequirePermission('people.manage', 'anywhere')
  list(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
  ): Promise<AuditPage> {
    const parsed = filters.safeParse(query);
    if (!parsed.success) throw new BadRequestException('Those filters are not valid.');
    const f = parsed.data;
    const where: string[] = [];
    const params: unknown[] = [];
    const param = (value: unknown): string => {
      params.push(value);
      return '$' + String(params.length);
    };
    if (f.group) {
      const patterns = GROUPS[f.group].map((p) => `e.action LIKE ${param(p)}`);
      where.push(`(${patterns.join(' OR ')})`);
    }
    if (f.actions) where.push(`e.action = ANY(${param(f.actions.split(','))}::text[])`);
    if (!access.organisationWide) {
      // People who work in the manager's branch: members of, or holding a role on, its nodes.
      const nodes = param(access.nodesWhere('people.manage'));
      const branch = `(SELECT m.user_id FROM memberships m WHERE m.node_id = ANY(${nodes}::uuid[])
                       UNION SELECT g.user_id FROM role_grants g
                       WHERE g.node_id = ANY(${nodes}::uuid[]))`;
      where.push(`(e.actor_user_id IN ${branch}
        OR (e.target_type = 'user' AND e.target_id IN ${branch})
        OR (e.target_type = 'node' AND e.target_id = ANY(${nodes}::uuid[]))
        OR (e.target_type = 'ticket' AND EXISTS (SELECT 1 FROM work_items w
            WHERE w.id = e.target_id AND w.team_node_id = ANY(${nodes}::uuid[]))))`);
    }
    if (f.personText) {
      const like = param(`%${f.personText.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where.push(`(a.display_name ILIKE ${like} OR a.email ILIKE ${like}
        OR r.display_name ILIKE ${like} OR r.email ILIKE ${like}
        OR e.details->>'email' ILIKE ${like}
        OR (e.target_type = 'user' AND EXISTS (SELECT 1 FROM users t WHERE t.id = e.target_id
            AND (t.display_name ILIKE ${like} OR t.email ILIKE ${like}))))`);
    }
    if (f.person) {
      const p = param(f.person);
      where.push(`(e.actor_user_id = ${p} OR e.real_actor_user_id = ${p} OR e.target_id = ${p})`);
    }
    // Days are counted in the organisation's own time zone.
    if (f.from) {
      where.push(`e.occurred_at >= (${param(f.from)}::date)::timestamp AT TIME ZONE o.time_zone`);
    }
    if (f.to) {
      where.push(`e.occurred_at < (${param(f.to)}::date + 1)::timestamp AT TIME ZONE o.time_zone`);
    }
    if (f.before) {
      const [at, id] = f.before.split('|');
      where.push(`(e.occurred_at, e.id) < (${param(at)}::timestamptz, ${param(id)}::uuid)`);
    }
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      // Looking at the log is itself recorded, once per visit rather than once per page.
      if (!f.before) {
        // The Home panel reloads often, so it is recorded at most once an hour per person.
        const recent = f.home
          ? await client.query(
              `SELECT 1 FROM audit_events WHERE action = 'audit.viewed' AND actor_user_id = $1
                 AND occurred_at > now() - interval '1 hour' LIMIT 1`,
              [s.userId],
            )
          : null;
        if (!recent?.rowCount) {
          await recordAudit(client, s.organisationId, { action: 'audit.viewed', ...actorOf(s) });
        }
      }
      const { rows } = await client.query<Row>(
        `SELECT e.id, e.occurred_at, e.action,
                to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at, e.details, e.ip_address,
                e.actor_user_id AS actor_id, a.display_name AS actor_name,
                e.real_actor_user_id AS real_actor_id, r.display_name AS real_actor_name,
                e.target_type, e.target_id,
                CASE e.target_type
                  WHEN 'user' THEN (SELECT display_name FROM users WHERE id = e.target_id)
                  WHEN 'node' THEN COALESCE((SELECT name FROM tree_nodes WHERE id = e.target_id),
                                            e.details->>'name')
                  WHEN 'organisation' THEN o.name
                END AS target_name
         FROM audit_events e
         JOIN organisations o ON o.id = e.organisation_id
         LEFT JOIN users a ON a.id = e.actor_user_id
         LEFT JOIN users r ON r.id = e.real_actor_user_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY e.occurred_at DESC, e.id DESC
         LIMIT ${PAGE_SIZE + 1}`,
        params,
      );
      const page = rows.slice(0, PAGE_SIZE);
      const deleted = await deletedUsers(
        client,
        page.flatMap((r) => [r.actor_id, r.target_type === 'user' ? r.target_id : null]),
      );
      const last = page.at(-1);
      return {
        // Deleted people's email addresses stay masked in the details.
        entries: page
          .map(toEntry)
          .map((entry) =>
            access.can('customers.manage')
              ? entry
              : { ...entry, details: hideRates(entry.details) },
          )
          .map((entry) =>
            deleted.has(entry.target?.id ?? '') || deleted.has(entry.actor?.id ?? '')
              ? { ...entry, details: maskValue(entry.details) }
              : entry,
          ),
        next: rows.length > PAGE_SIZE && last ? `${last.cursor_at}|${last.id}` : null,
      };
    });
  }
}
