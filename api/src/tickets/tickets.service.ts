import { queueNoResponseNote } from '../mail/outbox';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import type {
  BulkAssignResult,
  MyTicketCounts,
  PoolCount,
  AgentOption,
  AssignablePerson,
  AssignTicketRequest,
  CreateTicketRequest,
  TicketPage,
  TicketTypeView,
  TicketKind,
  TicketSlaClock,
  TicketView,
  UpdateTicketRequest,
  WorkItemPriority,
  WorkItemStatus,
  SiteFilterOption,
  TicketSiteOption,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { type Access, TICKET_KINDS, type TicketAction } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { NotificationsService } from '../realtime/notifications.service';
import { RealtimeService } from '../realtime/realtime.service';
import { withOrganisation } from '../db/tenant';
import {
  assignReference,
  findByReference,
  formatReference,
  parseReference,
  REFERENCE_SQL,
} from './references';
import { loadHistory, recordChanges, ticketChanges } from './history';
import { addTemplatePhases, readPhases } from './plan-templates';
import { addWatcher, followerIds } from './watchers';
import { findOrCreateRequester } from './requesters';
import { settleSite, ticketCompanyId } from './sites';
import { attachTimeLeft } from '../sla/left';
import { syncTicketSla } from '../sla/sla';

const NO_PERMISSION = 'You do not have permission to do that.';
const NOT_FOUND = 'That ticket does not exist, or you cannot see it.';
/** A ticket's kind is fixed once made. */
export const TYPE_LOCKED = 'A ticket can’t be changed to or from a Project ticket.';
const SERVICE_COMPANY =
  'Only project tickets have their own company and mail contacts; a service ticket’s company comes from its requester.';
const COMPANY_NEEDED = 'Choose the customer company for a project ticket.';
const PAGE_SIZE = 50;
const CLOSED: readonly WorkItemStatus[] = ['resolved', 'closed_no_response', 'merged'];

export const TICKET_SORTS = [
  'newest',
  'oldest',
  'updated',
  'priority',
  'due',
  'scheduled',
] as const;
export type TicketSort = (typeof TICKET_SORTS)[number];

/** How each sort orders the list. The ID comes last so the order is always the same. */
const ORDER: Record<TicketSort, string> = {
  newest: 'w.created_at DESC, w.id DESC',
  oldest: 'w.created_at ASC, w.id ASC',
  updated: 'w.updated_at DESC, w.id DESC',
  priority: `array_position(ARRAY['urgent','high','medium','low']::work_item_priority[], w.priority),
             w.created_at ASC, w.id ASC`,
  // Soonest due first; tickets with no due date last.
  due: 'w.due_at ASC NULLS LAST, w.created_at ASC, w.id ASC',
  // Soonest booked first, for the Upcoming calendar.
  scheduled: 'w.scheduled_start ASC NULLS LAST, w.created_at ASC, w.id ASC',
};

/** Table columns: what to order by (the direction is chosen by the person). */
const COLUMN_ORDER: Record<string, string> = {
  reference: 'w.created_at',
  subject: 'lower(w.subject)',
  requester: 'lower(COALESCE(rq.display_name, rq.email))',
  status: `array_position(ARRAY['new','open','reopened','pending','on_hold','resolved','closed_no_response','merged','cancelled']::work_item_status[], w.status)`,
  priority: `array_position(ARRAY['urgent','high','medium','low']::work_item_priority[], w.priority)`,
  type: 'lower(tt.name)',
  channel: 't.channel::text',
  team: 'lower(tn.name)',
  assignee: 'lower(au.display_name)',
  company: 'lower(co.name)',
  site: 'lower(cs.name)',
  due: 'w.due_at',
  scheduled: 'w.scheduled_start',
  created: 'w.created_at',
  updated: 'w.updated_at',
  closed: 'w.closed_at',
};
export const TICKET_COLUMN_SORTS = Object.keys(COLUMN_ORDER) as [string, ...string[]];

/** The ORDER BY for a list: a chosen column (only from the fixed list above), else a sort. */
function orderBy(f: { sort?: TicketSort; sortColumn?: string; sortDir?: 'asc' | 'desc' }): string {
  const expr = f.sortColumn ? COLUMN_ORDER[f.sortColumn] : undefined;
  if (!expr) return ORDER[f.sort ?? 'newest'];
  const dir = f.sortDir === 'desc' ? 'DESC' : 'ASC';
  return `${expr} ${dir} NULLS LAST, w.created_at DESC, w.id DESC`;
}

export interface TicketFilters {
  status?: WorkItemStatus[];
  priority?: WorkItemPriority[];
  /** A person's ID, 'me', or 'none' for unassigned. */
  assignee?: string;
  /** A node ID, or 'none' for tickets in no team. */
  team?: string;
  requester?: string;
  company?: string;
  /** Only tickets about this customer site. */
  site?: string;
  /** Only tickets whose requester is a VIP contact. */
  vip?: boolean;
  /**
   * Only tickets the person may work: their own teams and everything below. Coordinators, whose
   * job is to assign tickets and schedule work, get every ticket.
   */
  workable?: boolean;
  /** Only email tickets whose sender is not yet a known customer (the catch-all). */
  unknownSender?: boolean;
  /** Only service tickets, or only project tickets. */
  kind?: TicketKind;
  type?: string;
  /** Tags the ticket must all carry (ignoring capitals). */
  tag?: string[];
  /** Words to search for in subjects, the conversation and requesters, or a reference. */
  q?: string;
  /** Only tickets booked in this period (ISO times). */
  scheduledFrom?: string;
  scheduledTo?: string;
  sort?: TicketSort;
  /** A table column to sort by instead (with sortDir); empty values always come last. */
  sortColumn?: string;
  sortDir?: 'asc' | 'desc';
  /** VIP contacts' tickets first, then the usual order. */
  vipFirst?: boolean;
  /** How many tickets to skip: the `next` value from the previous page. */
  offset?: number;
}

/**
 * Who can see a ticket ('view'): everyone who works tickets anywhere sees every ticket, so
 * people know who is busy with what. Visibility settings
 * per group come later.
 *
 * Who can work a ticket ('work': reply, change status and so on):
 * - a super admin works every ticket;
 * - anyone who works a team (tickets.work there) works that team's tickets;
 * - the assignee always works their own tickets;
 * - tickets in no team (the Unassigned pool) are worked by anyone who can assign tickets.
 *
 * Moving a ticket to another team or person needs tickets.assign on both its current team
 * and the new one, except that someone who works a team may take an unassigned ticket in it
 * for themselves.
 */
/**
 * Managers and super admins can only be given tickets by managers, super admins and
 * coordinators, so a team lead or agent can't hand work
 * up to them. `seniorOf` says whether someone is a manager or super admin;
 * `assignsSeniorOf` whether they may give tickets to one.
 */
const hasRole = (user: string, roles: string) =>
  `EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = ${user} AND g.role IN (${roles}))`;
const SENIOR = `'global_admin', 'c_level', 'executive', 'lead'`;
const seniorOf = (user: string) => hasRole(user, SENIOR);
const assignsSeniorOf = (user: string) => hasRole(user, `${SENIOR}, 'coordinator'`);

/**
 * Who may give a ticket with no team to someone else: only those the picker offers teamless
 * people to, coordinators (for a C-level specialist), C-level and super admins. Team leads,
 * managers and executives give it to one of their teams along with the person.
 */
const givesTeamless = (access: Access) => access.can('tickets.assign') || access.coordinator;

/**
 * The Visibility table's part of a ticket's visibility: only kinds of ticket the person's
 * groups allow for this action (see, open, edit), and any ticket of a team that team-to-team
 * access opens to them, whatever its kind. Work items that aren't tickets are left alone.
 */
export function kindCondition(
  access: Access,
  action: TicketAction,
  params: unknown[],
  /** Whoever a ticket is assigned to can still see and open it (not change it). */
  assigneeId?: string,
): string {
  const kinds = access.kindsFor(action);
  if (kinds.length === TICKET_KINDS.length) return 'TRUE';
  let assigned = '';
  if (assigneeId && action !== 'edit') {
    params.push(assigneeId);
    assigned = ` OR w.assignee_user_id = $${params.length}`;
  }
  let extra = '';
  if (access.extraTeams(action).length > 0) {
    params.push(access.extraTeams(action));
    extra = ` OR w.team_node_id = ANY($${params.length}::uuid[])`;
  }
  const plain = `NOT EXISTS (SELECT 1 FROM tickets tk WHERE tk.work_item_id = w.id)${assigned}${extra}`;
  if (kinds.length === 0) return `(${plain})`;
  params.push(kinds);
  return `(${plain}
           OR EXISTS (SELECT 1 FROM tickets tk WHERE tk.work_item_id = w.id
                      AND tk.kind = ANY($${params.length}::ticket_kind[])))`;
}

/**
 * Which tickets a person may see (`see`: lists and search), open (`open`) or change (`edit`):
 * their place in the tree, and then the Visibility table's say about the kind of ticket.
 * Team-to-team access adds the tickets of the teams it names to both, unless `ownOnly`.
 */
function visibility(
  access: Access,
  userId: string,
  params: unknown[],
  action: TicketAction = 'see',
  ownOnly = false,
): string {
  const kind = kindCondition(access, action, params, userId);
  if (access.organisationWide) return kind;
  const works = access.nodesWhere('tickets.work');
  params.push(
    ownOnly ? works : [...works, ...access.extraTeams(action)],
    userId,
    access.nodesWhere('tickets.assign').length > 0,
    action !== 'edit' && works.length > 0,
  );
  const n = params.length;
  // Cancelled tickets can be viewed like any other; they
  // are read-only for good, so nothing more is needed here.
  return `(($${n}::boolean OR w.team_node_id = ANY($${n - 3}::uuid[]) OR w.assignee_user_id = $${n - 2}
            OR (w.team_node_id IS NULL AND $${n - 1}::boolean)) AND ${kind})`;
}

/** Status names as people read them, for notifications. */
const STATUS_WORDS: Record<WorkItemStatus, string> = {
  new: 'New',
  open: 'In progress',
  pending: 'Awaiting reply',
  on_hold: 'On hold',
  resolved: 'Resolved and closed',
  closed_no_response: 'Closed - No Response',
  reopened: 'Reopened',
  merged: 'Merged',
  cancelled: 'Cancelled',
};

interface SlaRow {
  response_minutes: number;
  resolution_minutes: number;
  always: boolean;
  first_response_at: Date | null;
  response_amber_at: Date | null;
  response_red_at: Date | null;
  response_due_at: Date | null;
  response_breached: boolean | null;
  resolution_amber_at: Date | null;
  resolution_red_at: Date | null;
  resolution_due_at: Date | null;
  resolution_breached: boolean | null;
}

interface Row {
  id: string;
  prefix: 'T' | 'K';
  number: number;
  subject: string;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  type_id: string | null;
  type_name: string | null;
  channel: TicketView['channel'];
  kind: TicketKind;
  requester_id: string | null;
  requester_email: string | null;
  requester_name: string | null;
  company_id: string | null;
  company_name: string | null;
  requester_vip: boolean | null;
  requester_company_id: string | null;
  requester_company_name: string | null;
  contacts: { id: string; email: string; displayName: string | null }[];
  assignee_id: string | null;
  assignee_name: string | null;
  team_id: string | null;
  team_name: string | null;
  due_at: Date | null;
  scheduled_start: Date | null;
  scheduled_end: Date | null;
  schedule_on_site: boolean;
  schedule_remind_minutes: number | null;
  site: { id: string; name: string; address: string } | null;
  tags: string[];
  cc: { email: string; displayName: string | null }[];
  follow_up: { id: string; reference: string } | null;
  merged_into: { id: string; reference: string } | null;
  plan_done: number | null;
  plan_total: number | null;
  time_minutes: number;
  attachment_count: number;
  sla: SlaRow | null;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

const SELECT = `
  SELECT w.id, ref.prefix, ref.number, w.subject, w.status, w.priority,
         tt.id AS type_id, tt.name AS type_name, t.channel, t.kind,
         rq.id AS requester_id, rq.email AS requester_email, rq.display_name AS requester_name, rq.vip AS requester_vip,
         rco.id AS requester_company_id, rco.name AS requester_company_name,
         co.id AS company_id, co.name AS company_name,
         COALESCE((SELECT json_agg(json_build_object('id', c.id, 'email', c.email,
                                                    'displayName', c.display_name)
                                   ORDER BY lower(COALESCE(c.display_name, c.email::text)))
                   FROM ticket_contacts tc JOIN requesters c ON c.id = tc.requester_id
                   WHERE tc.work_item_id = w.id), '[]') AS contacts,
         au.id AS assignee_id, au.display_name AS assignee_name,
         tn.id AS team_id, tn.name AS team_name,
         w.due_at, w.scheduled_start, w.scheduled_end, w.schedule_on_site,
         w.schedule_remind_minutes,
         CASE WHEN cs.id IS NULL THEN NULL
              ELSE json_build_object('id', cs.id, 'name', cs.name, 'address', cs.address) END AS site,
         w.created_at, w.updated_at, w.closed_at,
         COALESCE((SELECT array_agg(g.name::text ORDER BY g.name)
                   FROM work_item_tags wt JOIN tags g ON g.id = wt.tag_id
                   WHERE wt.work_item_id = w.id), '{}') AS tags,
         COALESCE((SELECT json_agg(json_build_object('email', cc.email, 'displayName', cc.display_name)
                                   ORDER BY cc.created_at, cc.email)
                   FROM ticket_cc cc WHERE cc.work_item_id = w.id), '[]') AS cc,
         (SELECT json_build_object('id', t.follow_up_of_id, 'reference', ${REFERENCE_SQL})
          FROM work_item_references r WHERE r.work_item_id = t.follow_up_of_id AND r.is_current) AS follow_up,
         (SELECT json_build_object('id', t.merged_into_id, 'reference', ${REFERENCE_SQL})
          FROM work_item_references r WHERE r.work_item_id = t.merged_into_id AND r.is_current) AS merged_into,
         CASE WHEN t.kind = 'project'
              THEN (SELECT count(*) FILTER (WHERE ps.done_at IS NOT NULL)::int
                    FROM project_subtasks ps WHERE ps.work_item_id = w.id) END AS plan_done,
         CASE WHEN t.kind = 'project'
              THEN (SELECT count(*)::int FROM project_subtasks ps WHERE ps.work_item_id = w.id) END AS plan_total,
         COALESCE((SELECT sum(te.duration_minutes)::int FROM time_entries te
                   WHERE te.work_item_id = w.id), 0) AS time_minutes,
         -- Customer files on a cancelled ticket are hidden, so they don't count either.
         (SELECT count(*)::int FROM attachments att
          JOIN messages am ON am.id = att.message_id
          WHERE am.work_item_id = w.id AND att.scan_status <> 'removed'
            AND NOT (w.status = 'cancelled' AND am.author_requester_id IS NOT NULL)) AS attachment_count,
         (SELECT row_to_json(x) FROM (
            SELECT ts.response_minutes, ts.resolution_minutes, ts.always, ts.first_response_at,
                   ts.response_amber_at, ts.response_red_at, ts.response_due_at,
                   ts.response_breached, ts.resolution_amber_at, ts.resolution_red_at,
                   ts.resolution_due_at, ts.resolution_breached
            FROM ticket_sla ts WHERE ts.work_item_id = w.id) x) AS sla
  FROM work_items w
  JOIN tickets t ON t.work_item_id = w.id
  JOIN work_item_references ref ON ref.work_item_id = w.id AND ref.is_current
  LEFT JOIN ticket_types tt ON tt.id = t.type_id
  LEFT JOIN requesters rq ON rq.id = w.requester_id
  LEFT JOIN companies rco ON rco.id = rq.company_id
  -- The ticket's company: a project ticket's own, else its requester's. Lists filter, sort and
  -- search by this one.
  LEFT JOIN companies co ON co.id = COALESCE(t.company_id, rq.company_id)
  LEFT JOIN company_sites cs ON cs.id = t.site_id
  LEFT JOIN users au ON au.id = w.assignee_user_id
  LEFT JOIN tree_nodes tn ON tn.id = w.team_node_id`;

/** How a ticket's SLA looks to the web app. json columns arrive with dates as text. */
function slaView(row: Row): TicketView['sla'] {
  const x = row.sla;
  if (!x) return null;
  const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());
  const running = row.status === 'new' || row.status === 'open' || row.status === 'reopened';
  const clock = (
    target: number,
    breached: boolean | null,
    amber: Date | string | null,
    red: Date | string | null,
    due: Date | string | null,
  ): TicketSlaClock => ({
    state: breached === null ? (running ? 'running' : 'paused') : breached ? 'late' : 'met',
    targetMinutes: target,
    dueAt: iso(due),
    amberAt: iso(amber),
    redAt: iso(red),
    leftMinutes: null,
  });
  return {
    always: x.always,
    response: clock(
      x.response_minutes,
      x.response_breached,
      x.response_amber_at,
      x.response_red_at,
      x.response_due_at,
    ),
    resolution: clock(
      x.resolution_minutes,
      x.resolution_breached,
      x.resolution_amber_at,
      x.resolution_red_at,
      x.resolution_due_at,
    ),
  };
}

/**
 * Marks the tickets with something the person hasn't seen: a customer's message, or a
 * colleague's reply or note.
 */
async function attachUnread(
  client: PoolClient,
  access: Access,
  userId: string,
  tickets: TicketView[],
) {
  if (!tickets.length) return;
  const params: unknown[] = [userId, tickets.map((t) => t.id)];
  // Only on tickets they may open: others could never be read, and shouldn't show activity.
  const open = visibility(access, userId, params, 'open');
  const { rows } = await client.query<{ id: string }>(
    `SELECT DISTINCT m.work_item_id AS id
     FROM messages m
     JOIN work_items w ON w.id = m.work_item_id
     JOIN tickets t ON t.work_item_id = w.id
     LEFT JOIN ticket_reads tr ON tr.work_item_id = m.work_item_id AND tr.user_id = $1
     WHERE m.work_item_id = ANY($2) AND m.counts_unread
       AND m.author_user_id IS DISTINCT FROM $1
       AND (tr.seen_at IS NULL OR m.created_at > tr.seen_at)
       AND ${open}`,
    params,
  );
  const unread = new Set(rows.map((r) => r.id));
  for (const t of tickets) t.unread = unread.has(t.id);
}

function toView(row: Row): TicketView {
  return {
    id: row.id,
    reference: formatReference({ prefix: row.prefix, number: row.number }),
    subject: row.subject,
    status: row.status,
    priority: row.priority,
    type: row.type_id && row.type_name ? { id: row.type_id, name: row.type_name } : null,
    channel: row.channel,
    kind: row.kind,
    requester:
      row.requester_id && row.requester_email
        ? {
            id: row.requester_id,
            // Deleted on request: there is no address, so nothing is shown or emailed.
            email: row.requester_email.endsWith('@deleted.invalid') ? '' : row.requester_email,
            displayName: row.requester_name,
            company:
              row.requester_company_id && row.requester_company_name
                ? { id: row.requester_company_id, name: row.requester_company_name }
                : null,
            vip: row.requester_vip === true,
          }
        : null,
    company:
      row.company_id && row.company_name ? { id: row.company_id, name: row.company_name } : null,
    contacts: row.kind === 'project' ? row.contacts : [],
    assignee:
      row.assignee_id && row.assignee_name
        ? { id: row.assignee_id, displayName: row.assignee_name }
        : null,
    team: row.team_id && row.team_name ? { id: row.team_id, name: row.team_name } : null,
    dueAt: row.due_at?.toISOString() ?? null,
    scheduledStart: row.scheduled_start?.toISOString() ?? null,
    scheduledEnd: row.scheduled_end?.toISOString() ?? null,
    scheduleOnSite: row.schedule_on_site,
    scheduleRemindMinutes: row.schedule_remind_minutes,
    site: row.site,
    tags: row.tags,
    cc: row.cc,
    followUpOf: row.follow_up,
    mergedInto: row.merged_into,
    unknownSender:
      row.channel === 'email' &&
      row.kind === 'service' &&
      row.requester_id !== null &&
      row.requester_company_id === null &&
      !row.requester_email?.endsWith('@deleted.invalid'),
    progress: row.plan_total === null ? null : { done: row.plan_done ?? 0, total: row.plan_total },
    timeSpentMinutes: row.time_minutes,
    attachmentCount: row.attachment_count,
    sla: slaView(row),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    closedAt: row.closed_at?.toISOString() ?? null,
  };
}

/**
 * Turns typed search words into a PostgreSQL text-search query where every word must
 * appear, each matching as a prefix ("print" finds "printer"). Returns null when there are
 * no words. Only letters and digits are kept, so the query can never be malformed.
 */
export function searchQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 10);
  return words.length ? words.map((w) => `${w}:*`).join(' & ') : null;
}

/** Tidies tags: trimmed, no empties, no repeats (ignoring capitals). */
export function cleanTags(tags: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of tags) {
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (tag && !seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
  }
  return [...seen.values()];
}

/** The tags every ticket carries for its kind. People can't add or remove these. */
export const KIND_TAGS: Record<TicketKind, string> = { service: 'Service', project: 'Project' };
const RESERVED_TAGS = Object.values(KIND_TAGS).map((t) => t.toLowerCase());

/** A person's tags without the reserved kind tags, plus the one tag for the ticket's kind. */
export function withKindTag(tags: readonly string[], kind: TicketKind): string[] {
  const own = cleanTags(tags).filter((t) => !RESERVED_TAGS.includes(t.toLowerCase()));
  return [...own, KIND_TAGS[kind]];
}

/** Replaces a ticket's tags (the Service or Project tag is always kept in step with its kind). */
export async function setTicketTags(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  tags: readonly string[],
  kind: TicketKind,
): Promise<void> {
  const names = withKindTag(tags, kind);
  await client.query('DELETE FROM work_item_tags WHERE work_item_id = $1', [workItemId]);
  if (!names.length) return;
  await client.query(
    `INSERT INTO tags (organisation_id, name) SELECT $1, unnest($2::text[])
     ON CONFLICT (organisation_id, name) DO NOTHING`,
    [organisationId, names],
  );
  await client.query(
    `UPDATE tags SET name = k.name FROM unnest($2::text[]) AS k(name)
     WHERE tags.organisation_id = $1 AND tags.name = k.name AND tags.name::text <> k.name
       AND k.name IN ('Service', 'Project')`,
    [organisationId, names],
  );
  await client.query(
    `INSERT INTO work_item_tags (organisation_id, work_item_id, tag_id)
     SELECT $1, $2, id FROM tags WHERE name = ANY($3::citext[])`,
    [organisationId, workItemId, names],
  );
}

@Injectable()
export class TicketsService implements OnModuleInit {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly realtime: RealtimeService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    // Lets the live-updates socket check who may see which ticket, with the same rules.
    this.realtime.setViewChecker((s, access, id) =>
      this.run(s, async (client) => {
        try {
          return await this.resolve(client, s, access, id);
        } catch {
          return null;
        }
      }),
    );
  }

  /** Tells a person a ticket was given to them, unless they did it themselves. */
  async notifyAssigned(s: ActiveSession, ticket: TicketView, previousAssignee: string | null) {
    const to = ticket.assignee?.id;
    if (!to || to === s.userId || to === previousAssignee) return;
    // The change is already saved: a problem telling people never fails the request.
    try {
      const who = await this.nameOf(s, s.realUserId);
      await this.notifications.notify([
        {
          organisationId: s.organisationId,
          userId: to,
          kind: 'assigned',
          ticketId: ticket.id,
          ticketReference: ticket.reference,
          title: `Assigned to you: ${ticket.reference}`,
          body: `${who} gave you “${ticket.subject}”.`,
        },
      ]);
    } catch {
      // Logged by the notifications service where it matters.
    }
  }

  /**
   * Tells the people who follow a ticket (its assignee and its watchers) that its status
   * changed, or that it was given to someone else. The person who made the change is left
   * out, and so is whoever it was just assigned to (they hear "assigned to you" instead).
   */
  async notifyFollowers(
    s: ActiveSession,
    before: TicketView,
    after: TicketView,
    alreadyTold: readonly string[] = [],
  ) {
    const statusChanged = before.status !== after.status;
    const reassigned = (before.assignee?.id ?? null) !== (after.assignee?.id ?? null);
    if (!statusChanged && !reassigned) return;
    try {
      const followers = await this.run(s, (client) => followerIds(client, after.id));
      // The person it was taken off still hears about it, even on tickets that predate watchers.
      const previous = before.assignee?.id;
      const everyone = new Set(followers);
      if (previous && reassigned) everyone.add(previous);
      const who = await this.nameOf(s, s.realUserId);
      const ref = after.reference;
      const items: Parameters<NotificationsService['notify']>[0][number][] = [];
      for (const userId of everyone) {
        if (userId === s.userId || alreadyTold.includes(userId)) continue;
        const base = {
          organisationId: s.organisationId,
          userId,
          ticketId: after.id,
          ticketReference: ref,
        };
        if (statusChanged) {
          const resolved = after.status === 'resolved';
          items.push({
            ...base,
            kind: resolved ? 'resolved' : 'status',
            title: resolved ? `Resolved: ${ref}` : `Status changed: ${ref}`,
            body: `${who} changed “${after.subject}” from ${STATUS_WORDS[before.status]} to ${STATUS_WORDS[after.status]}.`,
          });
        } else if (userId !== after.assignee?.id) {
          items.push({
            ...base,
            kind: 'reassigned',
            title: `Reassigned: ${ref}`,
            body: after.assignee
              ? `${who} gave “${after.subject}” to ${after.assignee.displayName}.`
              : `${who} took “${after.subject}” off ${before.assignee?.displayName ?? 'its assignee'}.`,
          });
        }
      }
      await this.notifications.notify(items);
    } catch {
      // The change is saved; a problem telling people never fails it.
    }
  }

  async nameOf(s: ActiveSession, userId: string): Promise<string> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<{ display_name: string }>(
        'SELECT display_name FROM users WHERE id = $1',
        [userId],
      );
      return rows[0]?.display_name ?? 'Someone';
    });
  }

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  /** The ticket types people can choose from, in order. */
  types(s: ActiveSession, access: Access): Promise<TicketTypeView[]> {
    return this.run(s, async (client) => {
      // Only admins, managers and coordinators are offered the Project type, and nobody a kind
      // of ticket that is hidden from them.
      const service = access.mayDo('open', 'service') || access.extraTeams('open').length > 0;
      const { rows } = await client.query<TicketTypeView>(
        `SELECT id, name::text AS name, is_project AS project FROM ticket_types
         WHERE retired_at IS NULL AND CASE WHEN is_project THEN $1::boolean ELSE $2::boolean END
         ORDER BY position, name`,
        [access.projects && access.mayDo('edit', 'project'), service],
      );
      return rows;
    });
  }

  /** Open tickets in no team and with nobody assigned: the Unassigned pool. */
  poolCount(s: ActiveSession, access: Access): Promise<PoolCount> {
    return this.run(s, async (client) => {
      const params: unknown[] = [];
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM work_items w
         WHERE w.kind = 'ticket' AND w.team_node_id IS NULL AND w.assignee_user_id IS NULL
           AND w.status IN ('new', 'open', 'reopened', 'pending', 'on_hold')
           AND ${kindCondition(access, 'see', params, s.userId)}`,
        params,
      );
      return { count: rows[0]!.n };
    });
  }

  /** The person's own open tickets, how many are overdue and how many await the customer. */
  myCounts(s: ActiveSession, access: Access): Promise<MyTicketCounts> {
    return this.run(s, async (client) => {
      const params: unknown[] = [s.userId];
      const { rows } = await client.query<{ mine: number; overdue: number; awaiting: number }>(
        `SELECT count(*)::int AS mine,
                count(*) FILTER (WHERE w.due_at < now())::int AS overdue,
                count(*) FILTER (WHERE w.status = 'pending')::int AS awaiting
         FROM work_items w
         WHERE w.kind = 'ticket' AND w.assignee_user_id = $1
           AND w.status IN ('new', 'open', 'reopened', 'pending', 'on_hold')
           AND ${kindCondition(access, 'see', params, s.userId)}`,
        params,
      );
      return rows[0]!;
    });
  }

  /** Tags already in use that start with (or contain) the text, for suggestions. */
  tagSuggestions(s: ActiveSession, text: string): Promise<string[]> {
    return this.run(s, async (client) => {
      const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const { rows } = await client.query<{ name: string }>(
        `SELECT name::text AS name FROM tags WHERE name ILIKE $1
         ORDER BY (name ILIKE $2) DESC, name LIMIT 20`,
        [like, like.slice(1)],
      );
      return rows.map((r) => r.name);
    });
  }

  list(s: ActiveSession, access: Access, f: TicketFilters): Promise<TicketPage> {
    const params: unknown[] = [];
    const param = (value: unknown): string => {
      params.push(value);
      return '$' + String(params.length);
    };
    const where = [visibility(access, s.userId, params)];
    if (f.status?.length) where.push(`w.status = ANY(${param(f.status)}::work_item_status[])`);
    // Cancelled tickets only show when asked for by status (the Cancelled view, where a search
    // looks through cancelled tickets only); the quick search and other lists leave them out.
    if (!f.status?.includes('cancelled')) where.push("w.status <> 'cancelled'");
    if (f.priority?.length) {
      where.push(`w.priority = ANY(${param(f.priority)}::work_item_priority[])`);
    }
    if (f.assignee === 'none') where.push('w.assignee_user_id IS NULL');
    else if (f.assignee) {
      where.push(`w.assignee_user_id = ${param(f.assignee === 'me' ? s.userId : f.assignee)}`);
    }
    // Booked time that overlaps the period, for the Upcoming calendar.
    if (f.scheduledFrom) where.push(`w.scheduled_end > ${param(f.scheduledFrom)}`);
    if (f.scheduledTo) where.push(`w.scheduled_start < ${param(f.scheduledTo)}`);
    if (f.team === 'none') where.push('w.team_node_id IS NULL');
    else if (f.team) where.push(`w.team_node_id = ${param(f.team)}`);
    if (f.requester) where.push(`w.requester_id = ${param(f.requester)}`);
    if (f.company) where.push(`co.id = ${param(f.company)}`);
    if (f.site) where.push(`t.site_id = ${param(f.site)}`);
    // Another team's tickets can't be taken, so team-to-team access doesn't count here.
    if (f.workable && !access.coordinator) {
      where.push(visibility(access, s.userId, params, 'edit', true));
    }
    if (f.vip) where.push('rq.vip');
    if (f.unknownSender) {
      where.push(
        "t.channel = 'email' AND t.kind = 'service' AND rq.id IS NOT NULL AND rq.company_id IS NULL AND rq.erased_at IS NULL",
      );
    }
    if (f.type) where.push(`t.type_id = ${param(f.type)}`);
    if (f.kind) where.push(`t.kind = ${param(f.kind)}`);
    for (const tag of f.tag ?? []) {
      where.push(`EXISTS (SELECT 1 FROM work_item_tags wt JOIN tags g ON g.id = wt.tag_id
                          WHERE wt.work_item_id = w.id AND g.name = ${param(tag)})`);
    }
    if (f.q) {
      const ref = parseReference(f.q);
      const query = searchQuery(f.q);
      const like = param(`%${f.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const matches = [
        `rq.email ILIKE ${like}`,
        `rq.display_name ILIKE ${like}`,
        `co.name ILIKE ${like}`,
      ];
      if (query) {
        const tsq = `to_tsquery('simple', ${param(query)})`;
        matches.push(
          `w.search_vector @@ ${tsq}`,
          `EXISTS (SELECT 1 FROM messages m WHERE m.work_item_id = w.id AND m.search_vector @@ ${tsq})`,
        );
      }
      if (ref) {
        matches.push(`EXISTS (SELECT 1 FROM work_item_references r WHERE r.work_item_id = w.id
                        AND r.prefix = ${param(ref.prefix)} AND r.number = ${param(ref.number)})`);
      }
      where.push(`(${matches.join(' OR ')})`);
    }
    const offset = f.offset ?? 0;
    return this.run(s, async (client) => {
      // The list shows requesters' names and addresses, so looking at it is recorded
      // (once per visit, not once per page).
      if (!offset) {
        await recordAudit(client, s.organisationId, { action: 'tickets.listed', ...actorOf(s) });
      }
      const { rows } = await client.query<Row>(
        `${SELECT}
         WHERE w.kind = 'ticket' AND ${where.join(' AND ')}
         ORDER BY ${f.vipFirst ? 'COALESCE(rq.vip, false) DESC, ' : ''}${orderBy(f)}
         LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}`,
        params,
      );
      const tickets = rows.slice(0, PAGE_SIZE).map(toView);
      await attachTimeLeft(client, tickets);
      await attachUnread(client, access, s.userId, tickets);
      return {
        tickets,
        next: rows.length > PAGE_SIZE ? String(offset + PAGE_SIZE) : null,
      };
    });
  }

  /** Notes that the person has been shown the conversation up to this message. */
  markRead(s: ActiveSession, access: Access, ticket: string, messageId: string): Promise<void> {
    return this.run(s, async (client) => {
      const id = await this.resolve(client, s, access, ticket);
      // The message's own time, so one that arrives meanwhile stays unread.
      await client.query(
        `INSERT INTO ticket_reads (organisation_id, work_item_id, user_id, seen_at)
         SELECT m.organisation_id, m.work_item_id, $3, m.created_at
         FROM messages m WHERE m.id = $1 AND m.work_item_id = $2
         ON CONFLICT (work_item_id, user_id)
         DO UPDATE SET seen_at = GREATEST(ticket_reads.seen_at, EXCLUDED.seen_at)`,
        [messageId, id, s.userId],
      );
    });
  }

  /**
   * Finds a ticket's ID from its ID or any of its references (current or former): one the
   * person can see. Others are "not found".
   */
  async resolve(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    idOrReference: string,
  ): Promise<string> {
    let id: string | null = null;
    const ref = parseReference(idOrReference);
    if (ref) id = (await findByReference(client, ref))?.workItemId ?? null;
    else if (/^[0-9a-f-]{36}$/i.test(idOrReference)) id = idOrReference;
    if (!id) throw new NotFoundException(NOT_FOUND);
    const params: unknown[] = [id];
    const { rowCount } = await client.query(
      `SELECT 1 FROM work_items w WHERE w.id = $1 AND w.kind = 'ticket'
         AND ${visibility(access, s.userId, params, 'open')}`,
      params,
    );
    if (!rowCount) throw new NotFoundException(NOT_FOUND);
    return id;
  }

  /**
   * Like resolve, but the person must be able to work the ticket: seeing another team's
   * ticket isn't enough. For changes, and for what only the team sees (time spent).
   */
  async resolveWorkable(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    idOrReference: string,
  ): Promise<string> {
    const id = await this.resolve(client, s, access, idOrReference);
    const params: unknown[] = [id];
    const { rowCount } = await client.query(
      `SELECT 1 FROM work_items w WHERE w.id = $1 AND ${visibility(access, s.userId, params, 'edit')}`,
      params,
    );
    if (!rowCount) {
      const { rows } = await client.query<{ kind: TicketKind }>(
        'SELECT kind FROM tickets WHERE work_item_id = $1',
        [id],
      );
      // Not covered by team-to-team access either, or the check above would have passed.
      if (rows[0] && !access.mayDo('edit', rows[0].kind)) {
        throw new ForbiddenException(
          `Your group can’t change ${rows[0].kind} tickets (Admin, Settings, Visibility).`,
        );
      }
      throw new ForbiddenException('You can view this ticket, but only its team can change it.');
    }
    return id;
  }

  /** Like resolveWorkable, for a change: a cancelled ticket can't be changed any more. */
  async resolveForChange(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    idOrReference: string,
  ): Promise<string> {
    const id = await this.resolveWorkable(client, s, access, idOrReference);
    const { rows } = await client.query<{ status: WorkItemStatus }>(
      // Locked, so a merge running at the same moment finishes first and is seen below.
      'SELECT status FROM work_items WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (rows[0]?.status === 'cancelled') {
      throw new ConflictException('This ticket was cancelled, so it can’t be changed.');
    }
    const merged = await client.query<{ reference: string }>(
      `SELECT ${REFERENCE_SQL} AS reference
       FROM tickets t JOIN work_item_references r ON r.work_item_id = t.merged_into_id AND r.is_current
       WHERE t.work_item_id = $1`,
      [id],
    );
    if (merged.rows[0]) {
      throw new ConflictException(
        `This ticket was merged into ${merged.rows[0].reference}, so it can’t be changed. Work on that one.`,
      );
    }
    return id;
  }

  /**
   * Cancels a ticket logged by mistake or as a test. Its
   * requester is removed, customers' messages are blanked, any booking is cleared, and from
   * then on it is left out of searches and reports and can't be changed.
   */
  async cancel(s: ActiveSession, access: Access, idOrReference: string): Promise<TicketView> {
    const cancelled = await this.run(s, async (client) => {
      const id = await this.resolveForChange(client, s, access, idOrReference);
      const before = await this.load(client, id, false);
      await client.query(
        `UPDATE work_items SET status = 'cancelled', closed_at = COALESCE(closed_at, now()),
                requester_id = NULL, scheduled_start = NULL, scheduled_end = NULL,
                schedule_on_site = false, schedule_remind_minutes = NULL,
                schedule_reminded_for = NULL, updated_at = now()
         WHERE id = $1`,
        [id],
      );
      await client.query('UPDATE tickets SET site_id = NULL WHERE work_item_id = $1', [id]);
      const blanked = await client.query(
        `UPDATE messages SET body = 'Removed when the ticket was cancelled.', body_html = NULL
         WHERE work_item_id = $1 AND author_requester_id IS NOT NULL`,
        [id],
      );
      // People copied in on the emails, the sender's address in the mail log, and any reply
      // still waiting to be emailed are customer details and customer contact too.
      await client.query('DELETE FROM ticket_cc WHERE work_item_id = $1', [id]);
      await client.query('UPDATE mail_messages SET from_address = NULL WHERE work_item_id = $1', [
        id,
      ]);
      await client.query(
        `UPDATE mail_outbox SET failed_at = now(), last_error = 'Ticket cancelled'
         WHERE work_item_id = $1 AND sent_at IS NULL AND failed_at IS NULL`,
        [id],
      );
      // A project's mail contacts are customer details too.
      const contacts = await client.query('DELETE FROM ticket_contacts WHERE work_item_id = $1', [
        id,
      ]);
      // Tickets merged into this one (and into those) carry the same customer's details, so
      // they get the same scrub; they stay Merged.
      const folded = await client.query<{ id: string }>(
        `WITH RECURSIVE m AS (
           SELECT work_item_id FROM tickets WHERE merged_into_id = $1
           UNION
           SELECT t.work_item_id FROM tickets t JOIN m ON t.merged_into_id = m.work_item_id
         )
         SELECT work_item_id AS id FROM m`,
        [id],
      );
      const foldedIds = folded.rows.map((r) => r.id);
      if (foldedIds.length > 0) {
        await client.query(
          'UPDATE work_items SET requester_id = NULL, updated_at = now() WHERE id = ANY($1::uuid[])',
          [foldedIds],
        );
        await client.query(
          'UPDATE tickets SET site_id = NULL WHERE work_item_id = ANY($1::uuid[])',
          [foldedIds],
        );
        await client.query('DELETE FROM ticket_cc WHERE work_item_id = ANY($1::uuid[])', [
          foldedIds,
        ]);
        await client.query('DELETE FROM ticket_contacts WHERE work_item_id = ANY($1::uuid[])', [
          foldedIds,
        ]);
        await client.query(
          'UPDATE mail_messages SET from_address = NULL WHERE work_item_id = ANY($1::uuid[])',
          [foldedIds],
        );
      }
      // Only the status in the history: a requester entry would copy their details again.
      await recordChanges(client, s.organisationId, id, s.userId, [
        { change: 'status', from: before.status, to: 'cancelled' },
      ]);
      await recordAudit(client, s.organisationId, {
        action: 'ticket.cancelled',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: {
          requesterRemoved: before.requester !== null,
          messagesBlanked: blanked.rowCount,
          contactsRemoved: contacts.rowCount,
          ...(foldedIds.length > 0 ? { mergedTicketsScrubbed: foldedIds.length } : {}),
        },
      });
      await syncTicketSla(client, s.organisationId, id);
      return this.load(client, id);
    });
    await this.notifyCancelled(s, cancelled);
    return cancelled;
  }

  /** Tells the people who follow a ticket that someone cancelled it (not the person who did). */
  private async notifyCancelled(s: ActiveSession, ticket: TicketView) {
    try {
      const followers = await this.run(s, (client) => followerIds(client, ticket.id));
      const who = await this.nameOf(s, s.realUserId);
      await this.notifications.notify(
        followers
          .filter((userId) => userId !== s.userId)
          .map((userId) => ({
            organisationId: s.organisationId,
            userId,
            kind: 'cancelled' as const,
            ticketId: ticket.id,
            ticketReference: ticket.reference,
            title: `Cancelled: ${ticket.reference}`,
            body: `${who} cancelled ticket ${ticket.reference}: ${ticket.subject}`,
          })),
      );
    } catch {
      // The ticket is cancelled; a problem telling people never fails it.
    }
  }

  /** Reloads a ticket after a change and records what changed in its history. */
  async recordAndLoad(
    client: PoolClient,
    s: ActiveSession,
    before: TicketView,
  ): Promise<TicketView> {
    const after = await this.load(client, before.id, false);
    await recordChanges(
      client,
      s.organisationId,
      before.id,
      s.userId,
      ticketChanges(before, after),
    );
    // The SLA clock follows the status, priority, requester and replies. It is worked out after
    // the history is written, so the SLA moving the due time is not logged as someone's edit.
    await syncTicketSla(client, s.organisationId, before.id);
    // Closing as Closed - No Response sends the customer the admin's note, if it is switched on.
    if (before.status !== 'closed_no_response' && after.status === 'closed_no_response') {
      await queueNoResponseNote(client, {
        organisationId: s.organisationId,
        workItemId: before.id,
      });
    }
    return this.load(client, before.id);
  }

  /**
   * A visible ticket's history, oldest first. For team leads and up: super admins, and the
   * managers and team leads over its team.
   */
  history(s: ActiveSession, access: Access, idOrReference: string) {
    return this.run(s, async (client) => {
      const id = await this.resolve(client, s, access, idOrReference);
      if (!access.organisationWide) {
        const { rows } = await client.query<{ team: string | null }>(
          'SELECT team_node_id AS team FROM work_items WHERE id = $1',
          [id],
        );
        const team = rows[0]?.team ?? null;
        const leads = team
          ? access.can('reports.view', team)
          : access.nodesWhere('reports.view').length > 0;
        if (!leads) {
          throw new ForbiddenException('Only team leads and managers can see a ticket’s history.');
        }
      }
      return loadHistory(client, id);
    });
  }

  /** `withLeft` false skips the SLA time-left maths, for snapshots that are only compared. */
  async load(client: PoolClient, id: string, withLeft = true): Promise<TicketView> {
    const { rows } = await client.query<Row>(`${SELECT} WHERE w.id = $1`, [id]);
    if (!rows[0]) throw new NotFoundException(NOT_FOUND);
    const view = toView(rows[0]);
    if (withLeft) await attachTimeLeft(client, [view]);
    return view;
  }

  get(s: ActiveSession, access: Access, idOrReference: string): Promise<TicketView> {
    return this.run(s, async (client) => {
      const id = await this.resolve(client, s, access, idOrReference);
      await recordAudit(client, s.organisationId, {
        action: 'ticket.viewed',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
      });
      return this.load(client, id);
    });
  }

  /** Checks the type is offered, and says which kind of ticket it makes. */
  private async checkType(client: PoolClient, typeId: string): Promise<TicketKind> {
    const { rows } = await client.query<{ is_project: boolean }>(
      'SELECT is_project FROM ticket_types WHERE id = $1 AND retired_at IS NULL',
      [typeId],
    );
    if (!rows[0]) throw new BadRequestException('Choose one of the ticket types.');
    return rows[0].is_project ? 'project' : 'service';
  }

  /** A ticket's site must be an active site of the ticket's own customer. */
  private async checkSite(client: PoolClient, id: string, siteId: string): Promise<void> {
    const company = await ticketCompanyId(client, id);
    const { rows } = await client.query<{ company_id: string; archived_at: Date | null }>(
      'SELECT company_id, archived_at FROM company_sites WHERE id = $1',
      [siteId],
    );
    const site = rows[0];
    if (!company) {
      throw new BadRequestException('Give the ticket a customer before choosing a site.');
    }
    if (!site || site.company_id !== company || site.archived_at) {
      throw new BadRequestException('That is not an active site of this ticket’s customer.');
    }
  }

  /** Every active customer site, for the ticket list's site filter. */
  siteFilterOptions(s: ActiveSession): Promise<SiteFilterOption[]> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<SiteFilterOption>(
        `SELECT st.id, st.name, c.name::text AS "companyName"
         FROM company_sites st JOIN companies c ON c.id = st.company_id
         WHERE st.archived_at IS NULL AND c.archived_at IS NULL
         ORDER BY lower(c.name::text), lower(st.name), st.id LIMIT 2000`,
      );
      return rows;
    });
  }

  /**
   * The sites a ticket can be set to: its customer's active sites (and the one it has now),
   * the requester's own first.
   */
  siteOptions(
    s: ActiveSession,
    access: Access,
    idOrReference: string,
  ): Promise<TicketSiteOption[]> {
    return this.run(s, async (client) => {
      const id = await this.resolveWorkable(client, s, access, idOrReference);
      const company = await ticketCompanyId(client, id);
      if (!company) return [];
      const { rows } = await client.query<TicketSiteOption>(
        `SELECT st.id, st.name, st.address,
                EXISTS (SELECT 1 FROM site_contacts sc
                        WHERE sc.site_id = st.id AND sc.requester_id = w.requester_id) AS "forRequester"
         FROM company_sites st
         JOIN work_items w ON w.id = $1
         JOIN tickets t ON t.work_item_id = w.id
         WHERE st.company_id = $2 AND (st.archived_at IS NULL OR st.id = t.site_id)
         ORDER BY 4 DESC, lower(st.name), st.id`,
        [id, company],
      );
      return rows;
    });
  }

  /** Checks a company can be chosen for a project ticket: it exists and isn't archived. */
  private async checkCompany(client: PoolClient, companyId: string): Promise<void> {
    const { rows } = await client.query<{ archived: boolean }>(
      'SELECT archived_at IS NOT NULL AS archived FROM companies WHERE id = $1',
      [companyId],
    );
    if (!rows[0]) throw new BadRequestException('Choose one of the customer companies.');
    if (rows[0].archived) {
      throw new BadRequestException(
        'That company is archived: choose another, or restore it first.',
      );
    }
  }

  /**
   * Replaces a project ticket's mail contacts. Each must be a contact at the ticket's company.
   */
  private async setContacts(
    client: PoolClient,
    organisationId: string,
    workItemId: string,
    companyId: string | null,
    contactIds: readonly string[],
  ): Promise<void> {
    const ids = [...new Set(contactIds)];
    if (ids.length) {
      if (!companyId) throw new BadRequestException(COMPANY_NEEDED);
      const { rows } = await client.query<{ n: number }>(
        // A contact already on the ticket may stay even if they have since moved company.
        `SELECT count(*)::int AS n FROM requesters r
         WHERE r.id = ANY($1::uuid[]) AND r.erased_at IS NULL
           AND (r.company_id = $2
                OR EXISTS (SELECT 1 FROM ticket_contacts tc
                           WHERE tc.work_item_id = $3 AND tc.requester_id = r.id))`,
        [ids, companyId, workItemId],
      );
      if (rows[0]!.n !== ids.length) {
        throw new BadRequestException('Mail contacts must be people at the ticket’s company.');
      }
    }
    await client.query(
      'DELETE FROM ticket_contacts WHERE work_item_id = $1 AND NOT (requester_id = ANY($2::uuid[]))',
      [workItemId, ids],
    );
    await client.query(
      `INSERT INTO ticket_contacts (organisation_id, work_item_id, requester_id)
       SELECT $1, $2, unnest($3::uuid[]) ON CONFLICT DO NOTHING`,
      [organisationId, workItemId, ids],
    );
  }

  /**
   * People a ticket can be given to by typing a name,
   * for coordinators and managers and up: everyone who works a team the person can assign in
   * (their team fills in), plus, going up (their place fills in): super admins and C-level can give to anyone
   * including managers and executives; an executive to the managers under them. Managers
   * reach team leads through their teams; coordinators also reach C-level. Team leads and agents
   * use the team's own list.
   */
  assignablePeople(s: ActiveSession, access: Access): Promise<AssignablePerson[]> {
    const allowed =
      access.organisationWide ||
      access.coordinator ||
      access.nodesWhere('people.manage').length > 0;
    if (!allowed) throw new ForbiddenException(NO_PERMISSION);
    return this.run(s, async (client) => {
      const team = await client.query<{ id: string; display_name: string; node_id: string }>(
        `SELECT u.id, u.display_name, p.node_id FROM users u
         JOIN (SELECT user_id, node_id FROM memberships
               UNION SELECT user_id, node_id FROM role_grants
                     WHERE role = 'team_lead' AND node_id IS NOT NULL) p ON p.user_id = u.id
         JOIN tree_nodes n ON n.id = p.node_id AND n.kind = 'team'
         WHERE u.status = 'active'`,
      );
      const people: AssignablePerson[] = team.rows
        .filter((r) => access.can('tickets.assign', r.node_id))
        .map((r) => ({ id: r.id, displayName: r.display_name, teamId: r.node_id }));
      const seen = new Set(people.map((p) => p.id));
      // Managers and above, for those who may hand tickets up to them.
      const seniors = await client.query<{
        id: string;
        display_name: string;
        role: string;
        node_id: string | null;
        place: string | null;
      }>(
        // `place` is where they sit on the organogram (a membership, or the node of a role),
        // so picking them also sets the ticket's group to it.
        `SELECT u.id, u.display_name, g.role, g.node_id,
                COALESCE((SELECT m.node_id FROM memberships m WHERE m.user_id = u.id LIMIT 1),
                         (SELECT g2.node_id FROM role_grants g2
                          WHERE g2.user_id = u.id AND g2.node_id IS NOT NULL LIMIT 1)) AS place
         FROM users u JOIN role_grants g ON g.user_id = u.id
         WHERE u.status = 'active' AND g.role IN ('global_admin', 'c_level', 'executive', 'lead')
         ORDER BY array_position(ARRAY['c_level', 'executive', 'lead', 'global_admin']::text[], g.role::text)`,
      );
      let underMe = new Set<string>();
      if (!access.organisationWide) {
        // An executive reaches the managers whose place is below their own division.
        const below = await client.query<{ id: string }>(
          `WITH RECURSIVE down AS (
             SELECT n.id FROM tree_nodes n JOIN role_grants g ON g.node_id = n.id
             WHERE g.user_id = $1 AND g.role = 'executive'
             UNION SELECT c.id FROM tree_nodes c JOIN down d ON c.parent_id = d.id)
           SELECT id FROM down`,
          [s.userId],
        );
        underMe = new Set(below.rows.map((r) => r.id));
      }
      const TITLES: Record<string, string> = {
        global_admin: 'Super admin',
        c_level: 'C-level',
        executive: 'Executive',
        lead: 'Manager',
      };
      for (const r of seniors.rows) {
        if (seen.has(r.id)) continue;
        // Coordinators reach C-level too, for the odd one who is the specialist for a service.
        const reach =
          access.organisationWide ||
          (access.coordinator && r.role === 'c_level') ||
          (r.role === 'lead' && r.node_id !== null && underMe.has(r.node_id));
        if (!reach) continue;
        seen.add(r.id);
        people.push({
          id: r.id,
          displayName: r.display_name,
          // Their place on the organogram, when the person may assign there.
          teamId: r.place && access.can('tickets.assign', r.place) ? r.place : null,
          title: TITLES[r.role] ?? 'Manager',
        });
      }
      return people.sort((a, b) => a.displayName.localeCompare(b.displayName));
    });
  }

  /** Checks the person can be given tickets in the team: active, and working it. */
  /**
   * The active people who work a team, so it can be given to one of them: its members and
   * anyone holding a role on it or above it (super admins included). Same rule as
   * checkAssignee.
   */
  agents(s: ActiveSession, teamNodeId: string): Promise<AgentOption[]> {
    return this.run(s, async (client) => {
      // The picker offers the team's own people: its members and its team lead. Higher tiers
      // (managers, executives, C-level, super admins) only take escalations, so they aren't
      // listed; the server still lets them be chosen
      // by people allowed to hand tickets up, for example from an escalation.
      const { rows } = await client.query<AgentOption>(
        `SELECT u.id, u.display_name AS "displayName" FROM users u
         WHERE u.status = 'active'
           AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.node_id = $1)
                OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id
                             AND g.role = 'team_lead' AND g.node_id = $1))
         ORDER BY u.display_name`,
        [teamNodeId],
      );
      return rows;
    });
  }

  private async checkAssignee(
    client: PoolClient,
    actorUserId: string,
    assigneeUserId: string,
    teamNodeId: string | null,
  ): Promise<void> {
    const { rows } = await client.query<{ status: string }>(
      'SELECT status FROM users WHERE id = $1',
      [assigneeUserId],
    );
    if (rows[0]?.status !== 'active') {
      throw new BadRequestException('Tickets can only be given to active people.');
    }
    if (assigneeUserId !== actorUserId) {
      const tiers = await client.query<{ ok: boolean }>(
        `SELECT NOT ${seniorOf('$1::uuid')} OR ${assignsSeniorOf('$2::uuid')} AS ok`,
        [assigneeUserId, actorUserId],
      );
      if (!tiers.rows[0]?.ok) {
        throw new ForbiddenException(
          'Only managers, coordinators and super admins can give tickets to a manager or super admin.',
        );
      }
    }
    if (teamNodeId === null) return;
    // Anyone who works the team: a member of it, or holding a role on it or above it.
    const works = await client.query(
      `WITH RECURSIVE up AS (
         SELECT id, parent_id FROM tree_nodes WHERE id = $2
         UNION ALL SELECT n.id, n.parent_id FROM tree_nodes n JOIN up ON n.id = up.parent_id)
       SELECT 1 WHERE EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND node_id = $2)
          OR EXISTS (SELECT 1 FROM role_grants WHERE user_id = $1
                       AND (role IN ('global_admin', 'c_level') OR node_id IN (SELECT id FROM up)))`,
      [assigneeUserId, teamNodeId],
    );
    if (!works.rowCount) {
      throw new BadRequestException('That person does not work in that team.');
    }
  }

  private setTags(
    client: PoolClient,
    organisationId: string,
    workItemId: string,
    tags: readonly string[],
    kind: TicketKind,
  ): Promise<void> {
    return setTicketTags(client, organisationId, workItemId, tags, kind);
  }

  async create(s: ActiveSession, access: Access, input: CreateTicketRequest): Promise<TicketView> {
    const team = input.teamNodeId ?? null;
    // A new ticket goes to a team the creator works, or to the Unassigned pool.
    if (team !== null && !access.can('tickets.work', team)) {
      throw new ForbiddenException(NO_PERMISSION);
    }
    const assignee = input.assigneeUserId ?? null;
    if (assignee !== null && assignee !== s.userId) {
      const mayAssign = team === null ? givesTeamless(access) : access.can('tickets.assign', team);
      if (!mayAssign) {
        throw new ForbiddenException(NO_PERMISSION);
      }
    }
    const created = await this.run(s, async (client) => {
      // The ticket's type is required; the Project type makes it a project ticket, and only
      // admins, managers and coordinators plan project work.
      const kind = await this.checkType(client, input.typeId);
      if (kind === 'project' && !(access.projects && access.mayDo('edit', 'project'))) {
        throw new ForbiddenException(NO_PERMISSION);
      }
      // Nobody makes a ticket that they then couldn't open.
      if (kind === 'service' && !access.mayDoIn('open', 'service', team)) {
        throw new ForbiddenException(
          'Your group doesn’t work service tickets, so you can’t create one.',
        );
      }
      // A project ticket belongs to a customer company and needs no individual requester; a
      // service ticket is for a requester, and its company comes from them.
      if (kind === 'project') {
        if (!input.companyId) throw new BadRequestException(COMPANY_NEEDED);
        await this.checkCompany(client, input.companyId);
      } else {
        if (input.companyId !== undefined || input.contactIds !== undefined) {
          throw new BadRequestException(SERVICE_COMPANY);
        }
        if (input.templateId) {
          throw new BadRequestException('Only project tickets start from a template.');
        }
        if (!input.requesterEmail) {
          throw new BadRequestException('Enter the requester’s email address.');
        }
      }
      if (assignee) await this.checkAssignee(client, s.userId, assignee, team);
      const requester = input.requesterEmail
        ? await findOrCreateRequester(client, s.organisationId, {
            email: input.requesterEmail,
            displayName: input.requesterName,
          })
        : null;
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO work_items (organisation_id, kind, subject, priority, requester_id,
                                 assignee_user_id, team_node_id, due_at, created_by_user_id)
         VALUES ($1, 'ticket', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          s.organisationId,
          input.subject.trim(),
          input.priority ?? 'medium',
          requester?.id ?? null,
          assignee,
          team,
          kind === 'project' ? (input.dueAt ?? null) : null, // a service ticket's due time is its SLA
          s.userId,
        ],
      );
      const id = rows[0]!.id;
      await client.query(
        `INSERT INTO tickets (organisation_id, work_item_id, type_id, channel, kind, company_id)
         VALUES ($1, $2, $3, 'agent', $4, $5)`,
        [s.organisationId, id, input.typeId, kind, kind === 'project' ? input.companyId : null],
      );
      if (kind === 'project' && input.contactIds?.length) {
        await this.setContacts(client, s.organisationId, id, input.companyId!, input.contactIds);
      }
      // A site chosen on the form, no site on purpose (null), or the requester's only one.
      if (input.siteId) {
        await this.checkSite(client, id, input.siteId);
        await client.query('UPDATE tickets SET site_id = $2 WHERE work_item_id = $1', [
          id,
          input.siteId,
        ]);
      } else if (input.siteId === undefined) {
        await settleSite(client, id);
      }
      if (input.templateId) {
        const found = await client.query<{ phases: unknown }>(
          'SELECT phases FROM project_templates WHERE id = $1',
          [input.templateId],
        );
        if (!found.rows[0]) throw new BadRequestException('That template does not exist.');
        await addTemplatePhases(client, s.organisationId, id, readPhases(found.rows[0].phases));
      }
      if (assignee) await addWatcher(client, s.organisationId, id, assignee, s.userId);
      const reference = await assignReference(client, s.organisationId, id, 'T');
      await this.setTags(client, s.organisationId, id, input.tags ?? [], kind);
      await recordAudit(client, s.organisationId, {
        action: 'ticket.created',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { reference: formatReference(reference) },
      });
      await recordChanges(client, s.organisationId, id, s.userId, [
        { change: 'created', from: null, to: { reference: formatReference(reference) } },
      ]);
      await syncTicketSla(client, s.organisationId, id);
      return this.load(client, id);
    });
    await this.notifyAssigned(s, created, null);
    return created;
  }

  async update(
    s: ActiveSession,
    access: Access,
    idOrReference: string,
    input: UpdateTicketRequest,
  ): Promise<TicketView> {
    let beforeView: TicketView | null = null;
    const updated = await this.run(s, async (client) => {
      const id = await this.resolveForChange(client, s, access, idOrReference);
      const before = await this.load(client, id, false);
      beforeView = before;
      const sets: string[] = [];
      const params: unknown[] = [id];
      const set = (column: string, value: unknown) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };
      if (input.subject !== undefined) set('subject', input.subject.trim());
      if (input.priority !== undefined) set('priority', input.priority);
      // Only project tickets have a hand-set due time; a service ticket's comes from its SLA.
      if (input.dueAt !== undefined && before.kind === 'project') set('due_at', input.dueAt);
      if (input.status !== undefined) {
        set('status', input.status);
        // Closing stamps the time; reopening clears it. Staying closed keeps the first time.
        sets.push(
          CLOSED.includes(input.status)
            ? 'closed_at = COALESCE(closed_at, now())'
            : 'closed_at = NULL',
        );
      }
      if (input.requesterEmail !== undefined) {
        const requester = await findOrCreateRequester(client, s.organisationId, {
          email: input.requesterEmail,
          displayName: input.requesterName,
        });
        set('requester_id', requester.id);
      }
      // Re-saving the type it already has is fine even if that type was retired since.
      if (input.typeId !== undefined && input.typeId !== before.type?.id) {
        // The type decides the kind, and the kind is fixed once the ticket is made: a ticket
        // never moves to or from the Project type, for anyone. The
        // service types still swap among themselves.
        const kind = await this.checkType(client, input.typeId);
        if (kind !== before.kind) throw new ConflictException(TYPE_LOCKED);
        await client.query('UPDATE tickets SET type_id = $2 WHERE work_item_id = $1', [
          id,
          input.typeId,
        ]);
      }
      if (input.companyId !== undefined || input.contactIds !== undefined) {
        if (before.kind !== 'project') throw new BadRequestException(SERVICE_COMPANY);
        const { rows } = await client.query<{ company_id: string | null }>(
          'SELECT company_id FROM tickets WHERE work_item_id = $1 FOR UPDATE',
          [id],
        );
        let company = rows[0]?.company_id ?? null;
        if (input.companyId !== undefined && input.companyId !== company) {
          await this.checkCompany(client, input.companyId);
          company = input.companyId;
          await client.query('UPDATE tickets SET company_id = $2 WHERE work_item_id = $1', [
            id,
            company,
          ]);
          // Contacts at the old company no longer get this project's mail.
          await client.query(
            `DELETE FROM ticket_contacts tc USING requesters r
             WHERE tc.work_item_id = $1 AND r.id = tc.requester_id
               AND r.company_id IS DISTINCT FROM $2`,
            [id, company],
          );
        }
        if (input.contactIds !== undefined) {
          await this.setContacts(client, s.organisationId, id, company, input.contactIds);
        }
      }
      // A new requester or customer may bring other sites: the old one goes if it isn't theirs,
      // and an empty one fills in when the requester has exactly one. Done once the
      // requester is saved with the work item, below.
      const customerChanged =
        (input.requesterEmail !== undefined &&
          input.requesterEmail.toLowerCase() !== before.requester?.email.toLowerCase()) ||
        (input.companyId !== undefined && input.companyId !== before.company?.id);
      // The Project or Service tag follows the kind and can't be removed by hand.
      if (input.tags !== undefined) {
        await this.setTags(client, s.organisationId, id, input.tags, before.kind);
      }
      sets.push('updated_at = now()');
      await client.query(`UPDATE work_items SET ${sets.join(', ')} WHERE id = $1`, params);
      // The site is checked against the customer as now saved. A site given with a new
      // customer must be that customer's; otherwise one that isn't theirs goes, and an empty
      // one fills in when the requester has exactly one.
      if (input.siteId !== undefined && input.siteId !== before.site?.id) {
        if (input.siteId !== null) await this.checkSite(client, id, input.siteId);
        await client.query('UPDATE tickets SET site_id = $2 WHERE work_item_id = $1', [
          id,
          input.siteId,
        ]);
      } else if (customerChanged && (input.siteId === undefined || input.siteId !== null)) {
        await settleSite(client, id);
      }
      // An agent undoing a close: if nobody ever answered, the response clock runs again (a
      // customer's reply reopening it keeps what it was judged on).
      if (input.status && CLOSED.includes(before.status) && !CLOSED.includes(input.status)) {
        await client.query(
          `UPDATE ticket_sla SET first_response_at = NULL, response_breached = NULL
           WHERE work_item_id = $1
             AND NOT EXISTS (SELECT 1 FROM messages WHERE work_item_id = $1
                             AND kind = 'reply' AND author_user_id IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM mail_messages WHERE work_item_id = $1
                             AND direction = 'out' AND kind = 'auto_reply')`,
          [id],
        );
      }
      return this.recordAndLoad(client, s, before);
    });
    await this.notifyFollowers(s, beforeView as unknown as TicketView, updated);
    return updated;
  }

  async assign(
    s: ActiveSession,
    access: Access,
    idOrReference: string,
    input: AssignTicketRequest,
  ): Promise<TicketView> {
    let previousAssignee: string | null = null;
    let beforeView: TicketView | null = null;
    const updated = await this.run(s, async (client) => {
      const id = await this.resolveForChange(client, s, access, idOrReference);
      const { rows } = await client.query<{
        team: string | null;
        assignee: string | null;
        start: Date | null;
        end: Date | null;
        onSite: boolean;
        remind: number | null;
      }>(
        `SELECT team_node_id AS team, assignee_user_id AS assignee,
                scheduled_start AS start, scheduled_end AS "end",
                schedule_on_site AS "onSite", schedule_remind_minutes AS remind
         FROM work_items WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const current = rows[0]!;
      previousAssignee = current.assignee;
      const team = input.teamNodeId === undefined ? current.team : input.teamNodeId;
      const assignee =
        input.assigneeUserId === undefined
          ? team === current.team
            ? current.assignee
            : null // moving to another team leaves it unassigned there, unless a person is given
          : input.assigneeUserId;

      const canAssign = (node: string | null) =>
        node === null
          ? access.can('tickets.assign') || access.nodesWhere('tickets.assign').length > 0
          : access.can('tickets.assign', node);
      // Taking an unassigned ticket in your own team for yourself needs no assign right.
      const takingForSelf =
        team === current.team &&
        current.assignee === null &&
        assignee === s.userId &&
        team !== null &&
        access.can('tickets.work', team);
      // The person working on a ticket can book (or clear) their own time on it.
      const ownSchedule =
        input.schedule !== undefined &&
        team === current.team &&
        assignee === current.assignee &&
        assignee === s.userId;
      if (!takingForSelf && !ownSchedule && !(canAssign(current.team) && canAssign(team))) {
        throw new ForbiddenException(NO_PERMISSION);
      }
      // With no team, nothing limits who the person can be, so putting someone on a teamless
      // ticket follows the same rule as for a new one, also when the ticket leaves its team
      // with them. Whoever already holds a teamless ticket may stay.
      const staysOn = current.team === null && assignee === current.assignee;
      const newTeamlessHolder =
        team === null && assignee !== null && assignee !== s.userId && !staysOn;
      if (newTeamlessHolder && !givesTeamless(access)) {
        throw new ForbiddenException(NO_PERMISSION);
      }
      if (assignee) await this.checkAssignee(client, s.userId, assignee, team);
      // A booking belongs to the person it was made for: it goes when they come off the
      // ticket, unless a new one is given.
      const kept = assignee === current.assignee && current.start && current.end;
      let schedule: { start: Date; end: Date; onSite: boolean; remind: number | null } | null = kept
        ? {
            start: current.start!,
            end: current.end!,
            onSite: current.onSite,
            remind: current.remind,
          }
        : null;
      if (input.schedule !== undefined) {
        // A moved booking keeps its On-site tick and reminder unless new ones are given; a
        // new booking is remote and reminds 15 minutes before, like a subtask's.
        const had = Boolean(kept);
        schedule = input.schedule && {
          start: new Date(input.schedule.start),
          end: new Date(input.schedule.end),
          onSite: input.schedule.onSite ?? (had ? current.onSite : false),
          remind:
            input.schedule.remindMinutes !== undefined
              ? input.schedule.remindMinutes
              : had
                ? current.remind
                : 15,
        };
        if (
          schedule &&
          schedule.remind !== null &&
          (!Number.isInteger(schedule.remind) || schedule.remind < 0 || schedule.remind > 10080)
        ) {
          throw new BadRequestException('Remind between 0 minutes and a week before.');
        }
      }
      if (schedule) {
        if (!assignee) {
          throw new BadRequestException('Choose a person to schedule it for.');
        }
        const hours = (schedule.end.getTime() - schedule.start.getTime()) / 3_600_000;
        if (!(hours > 0)) throw new BadRequestException('The end must be after the start.');
        if (hours > 24 * 14) throw new BadRequestException('Book at most 14 days at a time.');
      }
      const before = await this.load(client, id, false);
      beforeView = before;
      await client.query(
        `UPDATE work_items SET team_node_id = $2, assignee_user_id = $3, scheduled_start = $4,
                scheduled_end = $5, schedule_on_site = $6, schedule_remind_minutes = $7,
                schedule_reminded_for = CASE
                  WHEN assignee_user_id IS NOT DISTINCT FROM $3
                   AND scheduled_start IS NOT DISTINCT FROM $4::timestamptz
                   AND schedule_remind_minutes IS NOT DISTINCT FROM $7::int
                  THEN schedule_reminded_for END,
                updated_at = now()
         WHERE id = $1`,
        [
          id,
          team,
          assignee,
          schedule?.start ?? null,
          schedule?.end ?? null,
          schedule?.onSite ?? false,
          schedule?.remind ?? null,
        ],
      );
      // Being given a ticket is the one time someone is added as a watcher automatically.
      if (assignee && assignee !== current.assignee) {
        await addWatcher(client, s.organisationId, id, assignee, s.userId);
      }
      return this.recordAndLoad(client, s, before);
    });
    await this.notifyAssigned(s, updated, previousAssignee);
    await this.notifyFollowers(s, beforeView as unknown as TicketView, updated);
    return updated;
  }

  /**
   * Gives several tickets to a team and/or a person at once.
   * Each ticket goes through the
   * ordinary assign rules in its own transaction, so one the person may not change is skipped
   * with a reason and never stops the rest.
   */
  async bulkAssign(
    s: ActiveSession,
    access: Access,
    references: readonly string[],
    input: { teamNodeId?: string | null; assigneeUserId?: string | null },
  ): Promise<BulkAssignResult> {
    const unique = [...new Set(references)];
    const skipped: BulkAssignResult['skipped'] = [];
    let changed = 0;
    const done: string[] = [];
    for (const reference of unique) {
      try {
        if (input.teamNodeId === undefined && input.assigneeUserId) {
          const current = await this.get(s, access, reference);
          if (current.assignee?.id === input.assigneeUserId) {
            skipped.push({ reference, reason: 'Already assigned to that person.' });
            continue;
          }
        }
        await this.assign(s, access, reference, input);
        changed++;
        done.push(reference);
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() < 500) {
          skipped.push({ reference, reason: error.message });
        } else {
          throw error;
        }
      }
    }
    await this.run(s, (client) =>
      recordAudit(client, s.organisationId, {
        action: 'tickets.bulk_assigned',
        ...actorOf(s),
        details: {
          requested: unique.length,
          changed,
          skipped: skipped.length,
          changedReferences: done,
          skippedReferences: skipped.map((x) => x.reference),
          teamNodeId: input.teamNodeId ?? null,
          assigneeUserId: input.assigneeUserId ?? null,
        },
      }),
    );
    return { changed, skipped };
  }
}
