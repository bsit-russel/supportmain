import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { WatcherList } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService } from '../realtime/notifications.service';
import { recordChanges } from './history';
import { TicketsService } from './tickets.service';
import { addWatcher, ticketWorkers } from './watchers';

/**
 * Watchers. Anyone who can see a ticket can watch it
 * themselves; adding or removing someone else needs the right to change the ticket. The
 * person it is assigned to follows it automatically and can't stop while it is theirs.
 * Watching is never added automatically except when a ticket is given to someone (and when
 * they are @mentioned in a note).
 */
@Injectable()
export class WatchersService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly tickets: TicketsService,
    private readonly notifications: NotificationsService,
  ) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  private async load(
    client: PoolClient,
    s: ActiveSession,
    workItemId: string,
    canManage: boolean,
  ): Promise<WatcherList> {
    const { rows } = await client.query<{ id: string; displayName: string; assignee: boolean }>(
      `SELECT u.id, u.display_name AS "displayName",
              (u.id = w.assignee_user_id) AS assignee
       FROM work_items w
       JOIN users u ON u.status IN ('active', 'locked')
            AND (u.id = w.assignee_user_id
                 OR (u.id IN (SELECT user_id FROM ticket_watchers WHERE work_item_id = w.id)
                     AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
                          OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id))))
       WHERE w.id = $1
       ORDER BY (u.id = w.assignee_user_id) DESC, u.display_name`,
      [workItemId],
    );
    const me = rows.find((r) => r.id === s.userId);
    return {
      watchers: rows.map((r) => ({ id: r.id, displayName: r.displayName, assignee: r.assignee })),
      watching: me !== undefined,
      canStop: me !== undefined && !me.assignee,
      canManage,
    };
  }

  /** Whether the person may change the ticket (so may add and remove other watchers). */
  private async mayManage(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<boolean> {
    try {
      await this.tickets.resolveForChange(client, s, access, ticket);
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof ConflictException) return false;
      throw error;
    }
  }

  list(s: ActiveSession, access: Access, ticket: string): Promise<WatcherList> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      return this.load(client, s, id, await this.mayManage(client, s, access, ticket));
    });
  }

  /** Starts watching: yourself with no person given, otherwise the person named. */
  async add(
    s: ActiveSession,
    access: Access,
    ticket: string,
    userId: string | undefined,
  ): Promise<WatcherList> {
    const target = userId ?? s.userId;
    let notify: { id: string; reference: string; subject: string } | null = null;
    const result = await this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const manage = await this.mayManage(client, s, access, ticket);
      if (target !== s.userId && !manage) {
        throw new ForbiddenException('Only people who can change this ticket can add watchers.');
      }
      const [person] = await ticketWorkers(client, [target], id);
      if (!person) throw new BadRequestException('That person can’t watch tickets.');
      const before = await this.tickets.load(client, id, false);
      if (before.status === 'cancelled') {
        throw new ConflictException('This ticket was cancelled, so it can’t be changed.');
      }
      const alreadyFollowing = before.assignee?.id === target;
      if (!alreadyFollowing && (await addWatcher(client, s.organisationId, id, target, s.userId))) {
        await recordChanges(client, s.organisationId, id, s.userId, [
          { change: 'watcher', from: null, to: { id: person.id, name: person.displayName } },
        ]);
        if (target !== s.userId) {
          notify = { id, reference: before.reference, subject: before.subject };
        }
      }
      return this.load(client, s, id, manage);
    });
    const n = notify as { id: string; reference: string; subject: string } | null;
    if (n) {
      try {
        const who = await this.tickets.nameOf(s, s.realUserId);
        await this.notifications.notify([
          {
            organisationId: s.organisationId,
            userId: target,
            kind: 'watching',
            ticketId: n.id,
            ticketReference: n.reference,
            title: `Now watching: ${n.reference}`,
            body: `${who} added you as a watcher on “${n.subject}”.`,
          },
        ]);
      } catch {
        // The change is saved; a problem telling people never fails it.
      }
    }
    return result;
  }

  /** Stops watching: yourself, or (for those who can change the ticket) someone else. */
  remove(s: ActiveSession, access: Access, ticket: string, userId: string): Promise<WatcherList> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const manage = await this.mayManage(client, s, access, ticket);
      if (userId !== s.userId && !manage) {
        throw new ForbiddenException('Only people who can change this ticket can remove watchers.');
      }
      // Lock the ticket so a removal can't race with someone being assigned it.
      await client.query('SELECT 1 FROM work_items WHERE id = $1 FOR UPDATE', [id]);
      const before = await this.tickets.load(client, id, false);
      if (before.status === 'cancelled') {
        throw new ConflictException('This ticket was cancelled, so it can’t be changed.');
      }
      if (before.assignee?.id === userId) {
        throw new ConflictException(
          userId === s.userId
            ? 'This ticket is assigned to you, so you can’t stop following it.'
            : 'The person a ticket is assigned to always follows it.',
        );
      }
      const { rows } = await client.query<{ name: string }>(
        `DELETE FROM ticket_watchers t USING users u
         WHERE t.work_item_id = $1 AND t.user_id = $2 AND u.id = t.user_id
         RETURNING u.display_name AS name`,
        [id, userId],
      );
      if (rows[0]) {
        await recordChanges(client, s.organisationId, id, s.userId, [
          { change: 'watcher', from: { id: userId, name: rows[0].name }, to: null },
        ]);
      }
      return this.load(client, s, id, manage);
    });
  }
}
