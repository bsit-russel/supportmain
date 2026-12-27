import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { SlaRecipient } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService, type NewNotification } from '../realtime/notifications.service';
import { formatReference } from '../tickets/references';
import { canOpenTicket } from '../tickets/watchers';
import { syncTicketSla } from './sla';

const SWEEP_EVERY_MS = 60_000;
/** Tickets worked out again per organisation per sweep (policy changes and old tickets). */
const BATCH = 200;

type Clock = 'response' | 'resolution';

interface Due {
  work_item_id: string;
  stage: 1 | 2 | 3;
  subject: string;
  prefix: 'T' | 'K';
  number: number;
  assignee: string | null;
  team: string | null;
}

/**
 * The SLA worker (once a minute, in the API process like the task reminders). It does three
 * things per organisation: works out tickets whose policy changed or that had no SLA yet,
 * then sends the amber, red and breached warnings that have come due. A warning is claimed in
 * the database (the stage column) before it is sent, so each goes out once even with several
 * API processes running.
 */
@Injectable()
export class SlaSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SlaSweep');
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Runs one sweep over every organisation. Returns how many warnings were sent. */
  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      const { rows } = await this.pool.query<{ id: string }>('SELECT app_organisation_ids() AS id');
      for (const org of rows) {
        try {
          await this.refresh(org.id);
          sent += await this.alert(org.id);
        } catch (error) {
          this.log.warn(`SLA sweep failed for one organisation: ${String(error)}`);
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }

  /** Works out tickets marked stale, and open service tickets that have no SLA yet. */
  async refresh(organisationId: string, now: Date = new Date()): Promise<number> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `(SELECT s.work_item_id AS id FROM ticket_sla s WHERE s.stale LIMIT ${BATCH})
         UNION
         (SELECT w.id FROM work_items w JOIN tickets t ON t.work_item_id = w.id
          WHERE w.kind = 'ticket' AND t.kind = 'service'
            AND w.status IN ('new', 'open', 'reopened', 'pending', 'on_hold')
            AND NOT EXISTS (SELECT 1 FROM ticket_sla s WHERE s.work_item_id = w.id)
          LIMIT ${BATCH})`,
      );
      let done = 0;
      for (const r of rows) {
        // One ticket that cannot be worked out must not hold up the others: its changes are
        // rolled back on their own, and it is tried again next time.
        await client.query('SAVEPOINT sla_ticket');
        try {
          const free = await client.query(
            'SELECT 1 FROM work_items WHERE id = $1 FOR UPDATE SKIP LOCKED',
            [r.id],
          );
          if (free.rows.length > 0) await syncTicketSla(client, organisationId, r.id, now);
          await client.query('RELEASE SAVEPOINT sla_ticket');
          done++;
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT sla_ticket');
          this.log.warn(`SLA for ticket ${r.id} could not be worked out: ${String(error)}`);
        }
      }
      return done;
    });
  }

  /** Sends the warnings that have come due for one organisation. */
  async alert(organisationId: string): Promise<number> {
    const batches = await withOrganisation(this.pool, organisationId, async (client) => {
      const settings = (
        await client.query<{
          amber_percent: number;
          red_percent: number;
          amber_notify: SlaRecipient[];
          red_notify: SlaRecipient[];
          breach_notify: SlaRecipient[];
        }>('SELECT * FROM sla_settings')
      ).rows[0];
      if (!settings) return [];
      const out: NewNotification[] = [];
      for (const clock of ['response', 'resolution'] as Clock[]) {
        const due = await this.claim(client, clock);
        for (const d of due) {
          const who = await this.recipients(
            client,
            d,
            d.stage === 1
              ? settings.amber_notify
              : d.stage === 2
                ? settings.red_notify
                : settings.breach_notify,
          );
          const reference = formatReference({ prefix: d.prefix, number: d.number });
          const what = clock === 'response' ? 'first response' : 'resolution';
          const title =
            d.stage === 1
              ? `SLA yellow: ${reference}`
              : d.stage === 2
                ? `SLA amber: ${reference}`
                : `SLA breached: ${reference}`;
          const body =
            d.stage === 3
              ? `${d.subject}: the ${what} time has run out.`
              : `${d.subject}: ${d.stage === 1 ? settings.amber_percent : settings.red_percent}% of the ${what} time is used.`;
          for (const userId of who) {
            out.push({
              organisationId,
              userId,
              kind: 'sla',
              ticketId: d.work_item_id,
              ticketReference: reference,
              title,
              body,
            });
          }
        }
      }
      return out;
    });
    if (batches.length > 0) await this.notifications.notify(batches);
    return batches.length;
  }

  /** Marks the warnings that have come due as sent, and returns them. */
  private async claim(client: PoolClient, clock: Clock): Promise<Due[]> {
    const { rows } = await client.query<Due>(
      `WITH due AS (
         SELECT s.work_item_id,
                CASE WHEN s.${clock}_due_at <= now() THEN 3
                     WHEN s.${clock}_red_at <= now() THEN 2
                     WHEN s.${clock}_amber_at <= now() THEN 1 ELSE 0 END AS stage
         FROM ticket_sla s
         -- The amber time is never later than red or due, so this finds every warning.
         WHERE s.${clock}_stage < 3 AND s.${clock}_amber_at <= now()
       ), claimed AS (
         UPDATE ticket_sla s SET ${clock}_stage = due.stage
         FROM due WHERE s.work_item_id = due.work_item_id AND due.stage > s.${clock}_stage
         RETURNING s.work_item_id, due.stage
       )
       SELECT c.work_item_id, c.stage, w.subject, ref.prefix, ref.number,
              w.assignee_user_id AS assignee, w.team_node_id AS team
       FROM claimed c
       JOIN work_items w ON w.id = c.work_item_id
       JOIN work_item_references ref ON ref.work_item_id = w.id AND ref.is_current`,
    );
    return rows;
  }

  /** The active people a warning goes to, for the roles the organisation chose. */
  private async recipients(
    client: PoolClient,
    ticket: Due,
    roles: readonly SlaRecipient[],
  ): Promise<string[]> {
    const ids = new Set<string>();
    if (roles.includes('assignee') && ticket.assignee) ids.add(ticket.assignee);
    const grantRoles = [
      roles.includes('team_lead') && 'team_lead',
      roles.includes('manager') && 'lead',
      roles.includes('executive') && 'executive',
      roles.includes('coordinator') && 'coordinator',
    ].filter((r): r is string => typeof r === 'string');
    if (grantRoles.length > 0) {
      // Grants sit on the ticket's team or on a node above it. A ticket with no team is in
      // the Unassigned pool, which the coordinators run.
      const { rows } = await client.query<{ user_id: string }>(
        `WITH RECURSIVE up AS (
           SELECT id, parent_id FROM tree_nodes WHERE id = $1
           UNION ALL
           SELECT n.id, n.parent_id FROM tree_nodes n JOIN up ON n.id = up.parent_id
         )
         SELECT DISTINCT g.user_id FROM role_grants g
         JOIN users u ON u.id = g.user_id AND u.status = 'active'
         WHERE g.role::text = ANY($2::text[])
           AND (g.node_id IN (SELECT id FROM up)
                OR ($1::uuid IS NULL AND g.role::text = 'coordinator'))`,
        [ticket.team, grantRoles],
      );
      for (const r of rows) ids.add(r.user_id);
    }
    if (ids.size === 0) return [];
    const active = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE id = ANY($1::uuid[]) AND status = 'active'`,
      [[...ids]],
    );
    // Nobody is told about a ticket their group may not open (Admin, Settings, Visibility);
    // the person it is assigned to always hears about their own ticket.
    const told: string[] = [];
    for (const r of active.rows) {
      if (r.id === ticket.assignee || (await canOpenTicket(client, r.id, ticket.work_item_id))) {
        told.push(r.id);
      }
    }
    return told;
  }
}
