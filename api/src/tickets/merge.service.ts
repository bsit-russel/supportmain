import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { MergeTicketsResult } from '@supportmain/shared';
import type { Pool } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService } from '../realtime/notifications.service';
import { syncTicketSla } from '../sla/sla';
import { recordChanges } from './history';
import { REFERENCE_SQL } from './references';
import { TicketsService } from './tickets.service';
import { addWatcher, followerIds } from './watchers';

export const MAX_MERGE = 20;

interface Facts {
  id: string;
  reference: string;
  kind: 'service' | 'project';
  status: string;
  requester_id: string | null;
  company_id: string | null;
  assignee_user_id: string | null;
  team_node_id: string | null;
}

/**
 * Merging tickets: several tickets of the same customer
 * become one. The person chooses the ticket to keep; the others' messages (with their
 * attachments), time, copied people and watchers move onto it, each moved message marked with
 * where it came from. Each merged ticket is closed and shows where it went; it can't be
 * changed any more, and customer mail for it lands on the kept ticket. There is no undo.
 * Everything or nothing: one ticket the person may not change stops the whole merge.
 */
@Injectable()
export class MergeService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly tickets: TicketsService,
    private readonly notifications: NotificationsService,
  ) {}

  async merge(
    s: ActiveSession,
    access: Access,
    references: readonly string[],
    keepReference: string,
  ): Promise<MergeTicketsResult> {
    const asked = [...new Set(references.map((r) => r.trim()).filter(Boolean))];
    if (asked.length < 2) throw new BadRequestException('Choose at least two tickets to merge.');
    if (asked.length > MAX_MERGE) {
      throw new BadRequestException(`Merge at most ${MAX_MERGE} tickets at a time.`);
    }
    const notices: {
      userId: string;
      id: string;
      reference: string;
      keptReference: string;
      subject: string;
    }[] = [];
    const result = await withOrganisation(this.pool, s.organisationId, async (client) => {
      // Every ticket must be one the person may change; the first that isn't stops the merge.
      const ids = new Map<string, string>();
      for (const reference of asked) {
        try {
          ids.set(reference, await this.tickets.resolveForChange(client, s, access, reference));
        } catch (error) {
          // Say which of the tickets stopped the merge.
          if (error instanceof HttpException && error.getStatus() < 500) {
            throw new HttpException(`${reference}: ${error.message}`, error.getStatus());
          }
          throw error;
        }
      }
      const keepId = ids.get(keepReference);
      if (!keepId) throw new BadRequestException('Choose which of the tickets to keep.');
      if (new Set(ids.values()).size !== ids.size) {
        throw new BadRequestException('Two of those references are the same ticket.');
      }
      // Lock in a fixed order so two merges at once can't wait on each other.
      const ordered = [...ids.values()].sort();
      const { rows } = await client.query<Facts>(
        `SELECT w.id, ${REFERENCE_SQL} AS reference, t.kind, w.status::text AS status,
                w.requester_id, COALESCE(t.company_id, rq.company_id) AS company_id,
                w.assignee_user_id, w.team_node_id
         FROM work_items w
         JOIN tickets t ON t.work_item_id = w.id
         JOIN work_item_references r ON r.work_item_id = w.id AND r.is_current
         LEFT JOIN requesters rq ON rq.id = w.requester_id
         WHERE w.id = ANY($1::uuid[]) ORDER BY w.id FOR UPDATE OF w`,
        [ordered],
      );
      if (rows.length !== ordered.length) throw new NotFoundException('Ticket not found.');
      const facts = new Map(rows.map((r) => [r.id, r]));
      const name = (id: string) => facts.get(id)!.reference;
      for (const f of rows) {
        if (f.kind !== 'service') {
          throw new BadRequestException(
            `${f.reference} is a project ticket; only service tickets merge.`,
          );
        }
        const merged = await client.query(
          'SELECT 1 FROM tickets WHERE work_item_id = $1 AND merged_into_id IS NOT NULL',
          [f.id],
        );
        // resolveForChange checked before the lock; a merge may have finished since.
        if (merged.rowCount) {
          throw new ConflictException(`${f.reference} was merged into another ticket meanwhile.`);
        }
        if (f.status === 'cancelled') {
          throw new ConflictException(`${f.reference} was cancelled, so it can’t be merged.`);
        }
      }
      const keep = facts.get(keepId)!;
      // Team-to-team access lets people change another team's ticket, not take it away: merging
      // one into a ticket outside that team would.
      for (const f of rows) {
        if (
          f.team_node_id !== null &&
          f.team_node_id !== keep.team_node_id &&
          f.assignee_user_id !== s.userId &&
          !access.can('tickets.work', f.team_node_id)
        ) {
          throw new ForbiddenException(
            `${f.reference} belongs to another team, so it can only be merged into a ticket of that team.`,
          );
        }
      }
      if (['resolved', 'closed_no_response', 'merged'].includes(keep.status)) {
        throw new ConflictException(
          `${keep.reference} is closed. Keep a ticket that is still open, or reopen it first.`,
        );
      }
      // The same customer: the same company, or (with no company) the same sender.
      const customers = new Set(
        rows.map((f) =>
          f.company_id ? `c:${f.company_id}` : f.requester_id ? `r:${f.requester_id}` : '',
        ),
      );
      if (customers.size !== 1 || customers.has('')) {
        throw new ConflictException('Only tickets of the same customer can be merged.');
      }

      const merged: string[] = [];
      const org = s.organisationId;
      // Each person's place in the combined conversation: just before the oldest message they
      // haven't seen on any of these tickets, or at the newest if they have seen them all.
      await client.query(
        `INSERT INTO ticket_reads (organisation_id, work_item_id, user_id, seen_at)
         SELECT $1, $2, u.user_id,
                COALESCE(
                  min(m.created_at) FILTER (
                    WHERE m.counts_unread AND m.author_user_id IS DISTINCT FROM u.user_id
                      AND (tr.seen_at IS NULL OR m.created_at > tr.seen_at)
                  ) - interval '1 microsecond',
                  max(m.created_at))
         FROM (SELECT DISTINCT user_id FROM ticket_reads WHERE work_item_id = ANY($3::uuid[])) u
         JOIN messages m ON m.work_item_id = ANY($3::uuid[])
         LEFT JOIN ticket_reads tr ON tr.work_item_id = m.work_item_id AND tr.user_id = u.user_id
         GROUP BY u.user_id
         ON CONFLICT (work_item_id, user_id) DO UPDATE SET seen_at = EXCLUDED.seen_at`,
        [org, keepId, rows.map((f) => f.id)],
      );
      for (const f of rows) {
        if (f.id === keepId) continue;
        // Told afterwards: only people who still follow it and may open it.
        const told = await followerIds(client, f.id);
        // The conversation, with the moved messages marked. Attachments follow their message.
        await client.query(
          `UPDATE messages SET work_item_id = $1, merged_from_id = COALESCE(merged_from_id, $2)
           WHERE work_item_id = $2`,
          [keepId, f.id],
        );
        await client.query('UPDATE time_entries SET work_item_id = $1 WHERE work_item_id = $2', [
          keepId,
          f.id,
        ]);
        // Email threading and anything still waiting to be sent follow the conversation.
        await client.query('UPDATE mail_messages SET work_item_id = $1 WHERE work_item_id = $2', [
          keepId,
          f.id,
        ]);
        await client.query(
          // Rows the mail sender holds right now stay where they are (SKIP LOCKED): waiting for
          // them while holding the ticket lock could deadlock with the sender and send twice.
          `UPDATE mail_outbox SET work_item_id = $1
           WHERE id IN (SELECT id FROM mail_outbox
                        WHERE work_item_id = $2 AND sent_at IS NULL AND failed_at IS NULL
                        FOR UPDATE SKIP LOCKED)`,
          [keepId, f.id],
        );
        // Everyone who got this ticket's mail keeps getting it: its copied people and its
        // sender (when not the kept ticket's own), plus its other contacts.
        await client.query(
          `INSERT INTO ticket_cc (organisation_id, work_item_id, email, display_name)
           SELECT $1, $2, c.email, c.display_name FROM ticket_cc c WHERE c.work_item_id = $3
           ON CONFLICT DO NOTHING`,
          [org, keepId, f.id],
        );
        await client.query(
          `INSERT INTO ticket_cc (organisation_id, work_item_id, email, display_name)
           SELECT $1, $2, rq.email, rq.display_name FROM requesters rq
           WHERE rq.id = $3 AND rq.erased_at IS NULL AND rq.id IS DISTINCT FROM (SELECT requester_id FROM work_items WHERE id = $2)
           ON CONFLICT DO NOTHING`,
          [org, keepId, f.requester_id],
        );
        await client.query(
          `INSERT INTO ticket_contacts (organisation_id, work_item_id, requester_id)
           SELECT $1, $2, tc.requester_id FROM ticket_contacts tc WHERE tc.work_item_id = $3
           ON CONFLICT DO NOTHING`,
          [org, keepId, f.id],
        );
        // Copied across, so the merged ticket keeps none (a cancel never has to chase them).
        await client.query('DELETE FROM ticket_cc WHERE work_item_id = $1', [f.id]);
        await client.query('DELETE FROM ticket_contacts WHERE work_item_id = $1', [f.id]);
        await client.query(
          `INSERT INTO work_item_tags (organisation_id, work_item_id, tag_id)
           SELECT $1, $2, wt.tag_id FROM work_item_tags wt WHERE wt.work_item_id = $3
           ON CONFLICT DO NOTHING`,
          [org, keepId, f.id],
        );
        // The people who followed it follow the kept ticket, so nobody loses sight of it.
        const watchers = await client.query<{ user_id: string }>(
          `SELECT user_id FROM ticket_watchers WHERE work_item_id = $1`,
          [f.id],
        );
        const who = new Set(watchers.rows.map((w) => w.user_id));
        if (f.assignee_user_id) who.add(f.assignee_user_id);
        for (const userId of who) await addWatcher(client, org, keepId, userId, s.userId);
        // Closed, read-only, pointing at the kept ticket; its booking and SLA stop.
        await client.query('UPDATE tickets SET merged_into_id = $1 WHERE work_item_id = $2', [
          keepId,
          f.id,
        ]);
        await client.query(
          `UPDATE work_items SET status = 'merged'::work_item_status,
                 closed_at = COALESCE(closed_at, now()), updated_at = now(),
                 scheduled_start = NULL, scheduled_end = NULL,
                 schedule_on_site = false, schedule_remind_minutes = NULL, schedule_reminded_for = NULL
           WHERE id = $1`,
          [f.id],
        );
        await recordChanges(client, org, f.id, s.userId, [
          { change: 'merge', from: null, to: `Merged into ${keep.reference}` },
        ]);
        await recordChanges(client, org, keepId, s.userId, [
          { change: 'merge', from: null, to: `Merged ${name(f.id)} into this ticket` },
        ]);
        await syncTicketSla(client, org, f.id);
        merged.push(f.reference);
        const subject = (
          await client.query<{ subject: string }>('SELECT subject FROM work_items WHERE id = $1', [
            f.id,
          ])
        ).rows[0]!.subject;
        for (const userId of told) {
          if (userId === s.userId) continue;
          notices.push({
            userId,
            id: f.id,
            reference: f.reference,
            keptReference: keep.reference,
            subject,
          });
        }
      }
      await client.query('UPDATE work_items SET updated_at = now() WHERE id = $1', [keepId]);
      await syncTicketSla(client, org, keepId);
      await recordAudit(client, org, {
        action: 'tickets.merged',
        ...actorOf(s),
        details: { kept: keep.reference, merged },
      });
      return { kept: keep.reference, merged };
    });
    try {
      const who = await this.tickets.nameOf(s, s.realUserId);
      await this.notifications.notify(
        notices.map((n) => ({
          organisationId: s.organisationId,
          userId: n.userId,
          kind: 'status' as const,
          ticketId: n.id,
          ticketReference: n.reference,
          title: `Merged: ${n.reference} into ${n.keptReference}`,
          body: `${who} merged “${n.subject}” into ${n.keptReference}. Carry on there.`,
        })),
      );
    } catch {
      // The merge is saved; a problem telling people never undoes it.
    }
    return result;
  }
}
