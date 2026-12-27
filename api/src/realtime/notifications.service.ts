import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { NotificationList, NotificationView } from '@supportmain/shared';
import type { Pool } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { desktopAppWatching } from '../desktop/watching';
import { PushService } from './push.service';
import { RealtimeService } from './realtime.service';

export interface NewNotification {
  organisationId: string;
  userId: string;
  kind: NotificationView['kind'];
  /** Left out for notifications that are not about a ticket (a task reminder). */
  ticketId?: string;
  ticketReference?: string;
  title: string;
  body?: string;
  /** Where a push message opens; the ticket when left out. */
  url?: string;
}

interface Row {
  id: string;
  kind: NotificationView['kind'];
  title: string;
  body: string;
  ticket_reference: string | null;
  created_at: Date;
  read_at: Date | null;
}

const toView = (r: Row): NotificationView => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  body: r.body,
  ticketReference: r.ticket_reference,
  createdAt: r.created_at.toISOString(),
  read: r.read_at !== null,
});

const MAX_SHOWN = 50;

@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
  ) {}

  /**
   * Tells people something happened. Call it after the change itself has been saved: a
   * problem here is logged and never undoes or fails the change. Each person gets one
   * notification (and a live "something new" signal, and a push message if they allowed it).
   */
  async notify(items: readonly NewNotification[]): Promise<void> {
    for (const item of items) {
      try {
        await withOrganisation(this.pool, item.organisationId, (client) =>
          client.query(
            `INSERT INTO notifications (organisation_id, user_id, kind, ticket_id, ticket_reference,
                                        title, body)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              item.organisationId,
              item.userId,
              item.kind,
              item.ticketId ?? null,
              item.ticketReference ?? null,
              item.title,
              item.body ?? '',
            ],
          ),
        );
        this.realtime.notificationArrived(item.organisationId, item.userId);
        void this.push.send(item.organisationId, item.userId, {
          title: item.title,
          body: item.body ?? '',
          url: item.url ?? `/tickets/${item.ticketReference}`,
        });
      } catch (error) {
        this.log.warn(`Could not notify: ${String(error)}`);
      }
    }
  }

  /** The person's latest notifications, newest first, and how many are unread. */
  list(organisationId: string, userId: string): Promise<NotificationList> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const items = await client.query<Row>(
        `SELECT id, kind, title, body, ticket_reference, created_at, read_at
         FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT ${MAX_SHOWN}`,
        [userId],
      );
      const unread = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
        [userId],
      );
      return {
        unread: unread.rows[0]!.n,
        items: items.rows.map(toView),
        // The web app then leaves the chime and pop-up to the desktop app's card.
        desktopWatching: await desktopAppWatching(client, userId),
      };
    });
  }

  markRead(organisationId: string, userId: string, id: string): Promise<void> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE notifications SET read_at = COALESCE(read_at, now())
         WHERE id = $1 AND user_id = $2`,
        [id, userId],
      );
      if (!rowCount) throw new NotFoundException('No such notification.');
    });
  }

  markAllRead(organisationId: string, userId: string): Promise<void> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      await client.query(
        'UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL',
        [userId],
      );
    });
  }
}
