import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { CalendarItem, CalendarResponse } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { formatReference, type ReferencePrefix } from '../tickets/references';
import { kindCondition } from '../tickets/tickets.service';

/** The longest stretch one request may cover (a month view needs six weeks). */
export const MAX_RANGE_DAYS = 70;

const query = z.object({
  /** Whose calendar; the signed-in person's own when left out. */
  userId: z.string().uuid().optional(),
  /** Or everyone in a team or department (and the teams under it), together. */
  nodeId: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
});

type NodeInfo = NonNullable<CalendarResponse['node']>;

interface TicketRow {
  id: string;
  assignee: string;
  prefix: ReferencePrefix;
  number: number;
  subject: string;
  due_at: Date | null;
  /** Only project tickets have a hand-set due time to push out; a service ticket's is its SLA. */
  project: boolean;
  scheduled_start: Date | null;
  scheduled_end: Date | null;
  on_site: boolean;
  site_name: string | null;
  site_address: string | null;
}

interface TaskRow {
  id: string;
  user_id: string;
  title: string;
  date: string;
  time: string | null;
  at: Date;
  day_start: Date;
  remind_at: Date | null;
}

interface SubtaskRow {
  id: string;
  owner: string;
  title: string;
  prefix: ReferencePrefix;
  number: number;
  date: string | null;
  time: string | null;
  at: Date | null;
  day_start: Date | null;
  scheduled_start: Date | null;
  scheduled_end: Date | null;
  remind_minutes: number | null;
}

/**
 * The Calendar page's data: what one person has coming up between two moments. Like tickets,
 * everyone who works tickets can look at anyone's calendar (disabled and unknown people are
 * hidden); nothing here changes anything. Looking at someone else's is recorded, because task
 * titles are free text and can hold personal details.
 *
 * Other kinds (recurring tasks, site visits) add their own query here when those features exist.
 */
@Controller('calendar')
@UseGuards(SignedInGuard, PermissionGuard)
export class CalendarController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermission('tickets.work', 'anywhere')
  get(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() raw: unknown,
  ): Promise<CalendarResponse> {
    const parsed = query.safeParse(raw);
    if (!parsed.success) throw new BadRequestException('Give a "from" and "to" time.');
    const { from, to } = parsed.data;
    const span = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (!(span > 0) || span > MAX_RANGE_DAYS) {
      throw new BadRequestException(`Ask for between 1 and ${MAX_RANGE_DAYS} days at a time.`);
    }
    if (parsed.data.userId && parsed.data.nodeId) {
      throw new BadRequestException('Ask for one person or one team, not both.');
    }
    const userId = parsed.data.userId ?? s.userId;
    const nodeId = parsed.data.nodeId ?? null;
    const tz = this.config.timeZone;

    return withOrganisation(this.pool, s.organisationId, async (client) => {
      let person: { id: string; displayName: string } | null = null;
      let node: NodeInfo | null = null;
      let people: { id: string; displayName: string }[];
      if (nodeId) {
        const found = await client.query<NodeInfo>(
          'SELECT id, name, kind FROM tree_nodes WHERE id = $1',
          [nodeId],
        );
        if (!found.rows[0]) throw new NotFoundException('That team or department does not exist.');
        node = found.rows[0];
        // Everyone active who belongs to the node or to any team below it.
        const members = await client.query<{ id: string; displayName: string }>(
          `WITH RECURSIVE sub AS (
             SELECT id FROM tree_nodes WHERE id = $1
             UNION ALL
             SELECT c.id FROM tree_nodes c JOIN sub ON c.parent_id = sub.id)
           SELECT DISTINCT u.id, u.display_name AS "displayName"
           FROM memberships m JOIN sub ON sub.id = m.node_id
           JOIN users u ON u.id = m.user_id AND u.status = 'active'
           ORDER BY u.display_name, u.id`,
          [nodeId],
        );
        people = members.rows;
        await recordAudit(client, s.organisationId, {
          action: 'tasks.viewed',
          ...actorOf(s),
          targetType: 'node',
          targetId: nodeId,
          details: { via: 'calendar', people: people.length },
        });
      } else {
        const found = await client.query<{ id: string; displayName: string }>(
          `SELECT u.id, u.display_name AS "displayName" FROM users u
           WHERE u.id = $1 AND u.status = 'active'
             AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
                  OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id))`,
          [userId],
        );
        if (!found.rows[0]) throw new NotFoundException('That person does not exist.');
        person = found.rows[0];
        people = [person];
        if (userId !== s.userId) {
          await recordAudit(client, s.organisationId, {
            action: 'tasks.viewed',
            ...actorOf(s),
            targetType: 'user',
            targetId: userId,
            details: { via: 'calendar' },
          });
        }
      }
      const ids = people.map((p) => p.id);
      const nameOf = new Map(people.map((p) => [p.id, p.displayName]));
      const owner = (id: string) => ({ id, name: nameOf.get(id) ?? '' });

      // Open tickets assigned to them, by their due time and by their booked slot.
      // Other people's tickets only show if the Visibility table lets the viewer see that kind.
      const ticketParams: unknown[] = [ids, from, to, s.userId];
      const mayTicket = kindCondition(access, 'see', ticketParams);
      const tickets = await client.query<TicketRow>(
        `SELECT w.id, w.assignee_user_id AS assignee, ref.prefix, ref.number, w.subject, w.due_at,
                w.scheduled_start, w.scheduled_end, (tk.kind = 'project') AS project,
                w.schedule_on_site AS on_site, cs.name AS site_name, cs.address AS site_address
         FROM work_items w
         JOIN tickets tk ON tk.work_item_id = w.id
         LEFT JOIN company_sites cs ON cs.id = tk.site_id
         JOIN work_item_references ref ON ref.work_item_id = w.id AND ref.is_current
         WHERE w.kind = 'ticket' AND w.assignee_user_id = ANY($1::uuid[])
           AND w.status NOT IN ('resolved', 'closed_no_response', 'merged', 'cancelled')
           AND (w.assignee_user_id = $4 OR ${mayTicket})
           AND ((w.due_at >= $2 AND w.due_at < $3)
                OR (w.scheduled_end > $2 AND w.scheduled_start < $3))
         ORDER BY COALESCE(w.scheduled_start, w.due_at), w.id
         LIMIT 3000`,
        ticketParams,
      );

      // Tasks still to do with a due date; the time of day is read in the organisation's zone.
      const tasks = await client.query<TaskRow>(
        `SELECT id, user_id, title, to_char(due_date, 'YYYY-MM-DD') AS date,
                to_char(due_time, 'HH24:MI') AS time,
                ((due_date + COALESCE(due_time, time '00:00')) AT TIME ZONE $4) AS at,
                (due_date::timestamp AT TIME ZONE $4) AS day_start, remind_at
         FROM personal_tasks
         WHERE user_id = ANY($1::uuid[]) AND done_at IS NULL AND due_date IS NOT NULL
           AND CASE WHEN due_time IS NULL
                    -- All day: any overlap of the whole day with the range, so a device in
                    -- another time zone still sees it.
                    THEN (due_date::timestamp AT TIME ZONE $4) < $3
                         AND ((due_date + 1)::timestamp AT TIME ZONE $4) > $2
                    ELSE ((due_date + due_time) AT TIME ZONE $4) >= $2
                         AND ((due_date + due_time) AT TIME ZONE $4) < $3 END
         ORDER BY due_date, due_time NULLS FIRST, id
         LIMIT 3000`,
        [ids, from, to, tz],
      );

      // Tasks with a reminder but no due date sit on the calendar at their reminder time.
      const reminders = await client.query<{
        id: string;
        user_id: string;
        title: string;
        remind_at: Date;
      }>(
        `SELECT id, user_id, title, remind_at FROM personal_tasks
         WHERE user_id = ANY($1::uuid[]) AND done_at IS NULL AND due_date IS NULL
           AND remind_at >= $2 AND remind_at < $3
         ORDER BY remind_at, id LIMIT 3000`,
        [ids, from, to],
      );

      // Project subtasks their owner is to do: by due date and time, and by booked time.
      const subtaskParams: unknown[] = [ids, from, to, tz, s.userId];
      const maySubtask = kindCondition(access, 'see', subtaskParams);
      const subtasks = await client.query<SubtaskRow>(
        `SELECT st.id, st.owner_user_id AS owner, st.title, ref.prefix, ref.number,
                to_char(st.due_date, 'YYYY-MM-DD') AS date, to_char(st.due_time, 'HH24:MI') AS time,
                ((st.due_date + COALESCE(st.due_time, time '00:00')) AT TIME ZONE $4) AS at,
                (st.due_date::timestamp AT TIME ZONE $4) AS day_start,
                st.scheduled_start, st.scheduled_end, st.remind_minutes
         FROM project_subtasks st
         JOIN work_items w ON w.id = st.work_item_id
         JOIN work_item_references ref ON ref.work_item_id = w.id AND ref.is_current
         WHERE st.owner_user_id = ANY($1::uuid[]) AND st.done_at IS NULL
           AND (st.owner_user_id = $5 OR ${maySubtask})
           AND w.status NOT IN ('resolved', 'closed_no_response', 'merged', 'cancelled')
           AND ((st.scheduled_end > $2 AND st.scheduled_start < $3)
                OR (st.due_date IS NOT NULL AND CASE WHEN st.due_time IS NULL
                    THEN (st.due_date::timestamp AT TIME ZONE $4) < $3
                         AND ((st.due_date + 1)::timestamp AT TIME ZONE $4) > $2
                    ELSE ((st.due_date + st.due_time) AT TIME ZONE $4) >= $2
                         AND ((st.due_date + st.due_time) AT TIME ZONE $4) < $3 END))
         ORDER BY COALESCE(st.scheduled_start, st.due_date::timestamp AT TIME ZONE $4), st.id
         LIMIT 3000`,
        subtaskParams,
      );

      const items: CalendarItem[] = [];
      for (const t of subtasks.rows) {
        const reference = formatReference({ prefix: t.prefix, number: t.number });
        if (t.scheduled_start && t.scheduled_end) {
          items.push({
            key: `${t.id}:booked`,
            kind: 'ticket',
            title: `${t.title} (${reference})`,
            reference,
            why: 'booked',
            owner: owner(t.owner),
            dueAt: null,
            remindAt: null,
            start: t.scheduled_start.toISOString(),
            end: t.scheduled_end.toISOString(),
            allDay: false,
            date: null,
            visit: null,
            remindMinutes: t.remind_minutes,
          });
        }
        if (t.date) {
          items.push({
            key: `${t.id}:subtask`,
            kind: 'ticket',
            title: `${t.title} (${reference})`,
            reference,
            why: 'subtask',
            owner: owner(t.owner),
            dueAt: null,
            remindAt: null,
            start: (t.time ? t.at! : t.day_start!).toISOString(),
            end: null,
            allDay: t.time === null,
            date: t.date,
            visit: null,
            remindMinutes: null,
          });
        }
      }
      for (const t of reminders.rows) {
        items.push({
          key: `${t.id}:task`,
          kind: 'task',
          title: t.title,
          reference: null,
          why: 'reminder',
          owner: owner(t.user_id),
          dueAt: null,
          remindAt: null,
          start: t.remind_at.toISOString(),
          end: null,
          allDay: false,
          date: null,
          visit: null,
          remindMinutes: null,
        });
      }
      for (const t of tickets.rows) {
        const reference = formatReference({ prefix: t.prefix, number: t.number });
        if (t.due_at && t.due_at >= new Date(from) && t.due_at < new Date(to)) {
          items.push({
            key: `${t.id}:due`,
            kind: 'ticket',
            title: t.subject,
            reference,
            why: 'due',
            owner: owner(t.assignee),
            dueAt: null,
            remindAt: null,
            start: t.due_at.toISOString(),
            end: null,
            allDay: false,
            date: null,
            visit: null,
            remindMinutes: null,
          });
        }
        if (t.scheduled_start && t.scheduled_end) {
          // A visit on site (ticked On-site, and the ticket has a site) is a site visit.
          const visit =
            t.on_site && t.site_name ? { site: t.site_name, address: t.site_address ?? '' } : null;
          items.push({
            key: `${t.id}:scheduled`,
            kind: visit ? 'site_visit' : 'ticket',
            title: t.subject,
            reference,
            why: 'scheduled',
            owner: owner(t.assignee),
            dueAt: t.project ? (t.due_at?.toISOString() ?? null) : null,
            remindAt: null,
            start: t.scheduled_start.toISOString(),
            end: t.scheduled_end.toISOString(),
            allDay: false,
            date: null,
            visit,
            remindMinutes: null,
          });
        }
      }
      for (const t of tasks.rows) {
        items.push({
          key: `${t.id}:task`,
          kind: 'task',
          title: t.title,
          reference: null,
          why: 'task',
          owner: owner(t.user_id),
          dueAt: null,
          remindAt: t.remind_at?.toISOString() ?? null,
          start: (t.time ? t.at : t.day_start).toISOString(),
          end: null,
          allDay: t.time === null,
          date: t.date,
          visit: null,
          remindMinutes: null,
        });
      }
      return { person, node, items };
    });
  }
}
