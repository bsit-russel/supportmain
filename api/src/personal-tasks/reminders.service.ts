import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { formatReference } from '../tickets/references';
import { NotificationsService } from '../realtime/notifications.service';

/** How often the API looks for reminders that have come due. */
const SWEEP_EVERY_MS = 30_000;

/** A reminder more than this late (the server was down, say) is not sent any more. */
const TOO_LATE = '1 day';

/**
 * Sends task reminders: when a task's reminder time arrives, its owner gets a notification in
 * the bell and a push message (so it works with the tab closed). It runs in the API process
 * because that is where live updates and push are; several API processes are safe, because a
 * reminder is claimed in the database (`reminded_for`) before it is sent, so each goes out once.
 * Changing a task's reminder time makes it due again.
 */
@Injectable()
export class TaskRemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('TaskReminders');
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

  /** Sends every reminder that has come due, in every organisation. Returns how many. */
  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      const { rows } = await this.pool.query<{ id: string }>('SELECT app_organisation_ids() AS id');
      for (const org of rows) {
        try {
          sent += await this.sweepOrganisation(org.id);
        } catch (error) {
          this.log.warn(`Reminders failed for one organisation: ${String(error)}`);
        }
      }
    } catch (error) {
      this.log.warn(`Reminder sweep failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
    return sent;
  }

  private async sweepOrganisation(organisationId: string): Promise<number> {
    // Claim and read in one statement; a done task or a disabled person gets nothing.
    const due = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string; user_id: string; title: string }>(
        `UPDATE personal_tasks t SET reminded_for = t.remind_at
         WHERE t.done_at IS NULL AND t.remind_at <= now()
           AND t.remind_at > now() - interval '${TOO_LATE}'
           AND t.reminded_for IS DISTINCT FROM t.remind_at
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id AND u.status = 'active')
         RETURNING t.id, t.user_id, t.title`,
      );
      return rows;
    });
    if (due.length > 0) {
      await this.notifications.notify(
        due.map((t) => ({
          organisationId,
          userId: t.user_id,
          kind: 'reminder' as const,
          title: 'Task reminder',
          body: t.title,
          url: '/tasks',
        })),
      );
    }
    return (
      due.length +
      (await this.sweepBookings(organisationId)) +
      (await this.sweepTicketBookings(organisationId))
    );
  }

  /**
   * Tickets whose assignee has a booked slot with a reminder (the Schedule form's box, the
   * same as for subtasks): told the chosen number of minutes before the start. Booking again
   * or moving the slot makes it due again; not sent for a slot that started over an hour ago
   * or for a closed ticket. Do Not Disturb is applied by the notification service.
   */
  private async sweepTicketBookings(organisationId: string): Promise<number> {
    const due = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{
        user_id: string;
        work_item_id: string;
        subject: string;
        prefix: 'T' | 'K';
        number: number;
        start: Date;
        site: string | null;
      }>(
        `UPDATE work_items w SET schedule_reminded_for = w.scheduled_start
         FROM tickets t, work_item_references ref
         WHERE t.work_item_id = w.id AND ref.work_item_id = w.id AND ref.is_current
           AND w.kind = 'ticket' AND w.assignee_user_id IS NOT NULL
           AND w.status NOT IN ('resolved', 'closed_no_response', 'merged', 'cancelled')
           AND w.schedule_remind_minutes IS NOT NULL AND w.scheduled_start IS NOT NULL
           AND w.scheduled_start - w.schedule_remind_minutes * interval '1 minute' <= now()
           AND w.scheduled_start > now() - interval '1 hour'
           AND w.schedule_reminded_for IS DISTINCT FROM w.scheduled_start
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = w.assignee_user_id AND u.status = 'active')
         RETURNING w.assignee_user_id AS user_id, w.id AS work_item_id, w.subject, ref.prefix,
                   ref.number, w.scheduled_start AS start,
                   (CASE WHEN w.schedule_on_site
                         THEN (SELECT cs.name FROM company_sites cs WHERE cs.id = t.site_id) END) AS site`,
      );
      return rows;
    });
    if (due.length === 0) return 0;
    await this.notifications.notify(
      due.map((t) => {
        const reference = formatReference({ prefix: t.prefix, number: t.number });
        return {
          organisationId,
          userId: t.user_id,
          kind: 'reminder' as const,
          ticketId: t.work_item_id,
          ticketReference: reference,
          title: t.site ? `Site visit soon: ${reference}` : `Booked time soon: ${reference}`,
          body: t.site ? `${t.subject} (${t.site})` : t.subject,
        };
      }),
    );
    return due.length;
  }

  /**
   * Project subtasks whose owner booked time with a reminder: the owner is told the chosen
   * number of minutes before the booked start. Not sent for a slot that started over an hour
   * ago, a ticked subtask, or a cancelled or closed ticket.
   */
  private async sweepBookings(organisationId: string): Promise<number> {
    const due = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{
        user_id: string;
        title: string;
        work_item_id: string;
        subject: string;
        prefix: 'T' | 'K';
        number: number;
        start: Date;
      }>(
        `UPDATE project_subtasks st SET reminded_for = st.scheduled_start
         FROM work_items w JOIN work_item_references ref ON ref.work_item_id = w.id AND ref.is_current
         WHERE w.id = st.work_item_id AND st.done_at IS NULL
           AND w.status NOT IN ('resolved', 'closed_no_response', 'merged', 'cancelled')
           AND st.remind_minutes IS NOT NULL AND st.scheduled_start IS NOT NULL
           AND st.scheduled_start - st.remind_minutes * interval '1 minute' <= now()
           AND st.scheduled_start > now() - interval '1 hour'
           AND st.reminded_for IS DISTINCT FROM st.scheduled_start
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = st.owner_user_id AND u.status = 'active')
         RETURNING st.owner_user_id AS user_id, st.title, st.work_item_id, w.subject,
                   ref.prefix, ref.number, st.scheduled_start AS start`,
      );
      return rows;
    });
    if (due.length === 0) return 0;
    await this.notifications.notify(
      due.map((t) => {
        const reference = formatReference({ prefix: t.prefix, number: t.number });
        return {
          organisationId,
          userId: t.user_id,
          kind: 'reminder' as const,
          ticketId: t.work_item_id,
          ticketReference: reference,
          title: `Booked time soon: ${reference}`,
          body: `${t.title} (${t.subject})`,
        };
      }),
    );
    return due.length;
  }
}
