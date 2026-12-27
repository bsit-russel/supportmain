import type { TicketChange, TicketView } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import { deletedUsers, FORMER_STAFF } from '../audit/mask';

type Change = Pick<TicketChange, 'change' | 'from' | 'to'>;

const named = (value: { id: string; name: string } | null) =>
  value ? { id: value.id, name: value.name } : null;

/** The differences between a ticket before and after a change, as history entries. */
export function ticketChanges(before: TicketView, after: TicketView): Change[] {
  const changes: Change[] = [];
  const add = (change: Change['change'], from: unknown, to: unknown) => {
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ change, from, to });
  };
  add('subject', before.subject, after.subject);
  add('status', before.status, after.status);
  add('priority', before.priority, after.priority);
  add('type', named(before.type), named(after.type));
  add(
    'requester',
    before.requester && {
      id: before.requester.id,
      name: before.requester.displayName ?? before.requester.email,
    },
    after.requester && {
      id: after.requester.id,
      name: after.requester.displayName ?? after.requester.email,
    },
  );
  // A project ticket's own company; a service ticket's follows its requester (recorded above).
  if (before.kind === 'project' && after.kind === 'project') {
    add('company', named(before.company), named(after.company));
  }
  const contact = (c: TicketView['contacts'][number]) => ({
    id: c.id,
    name: c.displayName ?? c.email,
  });
  const left = before.contacts.filter((c) => !after.contacts.some((a) => a.id === c.id));
  const joined = after.contacts.filter((c) => !before.contacts.some((b) => b.id === c.id));
  if (left.length || joined.length) {
    changes.push({ change: 'contacts', from: left.map(contact), to: joined.map(contact) });
  }
  add('site', named(before.site), named(after.site));
  add('team', named(before.team), named(after.team));
  add(
    'assignee',
    before.assignee && { id: before.assignee.id, name: before.assignee.displayName },
    after.assignee && { id: after.assignee.id, name: after.assignee.displayName },
  );
  add('due', before.dueAt, after.dueAt);
  add(
    'scheduled',
    before.scheduledStart && { start: before.scheduledStart, end: before.scheduledEnd },
    after.scheduledStart && { start: after.scheduledStart, end: after.scheduledEnd },
  );
  const removed = before.tags.filter((t) => !after.tags.includes(t));
  const added = after.tags.filter((t) => !before.tags.includes(t));
  if (removed.length || added.length) changes.push({ change: 'tags', from: removed, to: added });
  return changes;
}

/** Records history entries for a work item, in the same transaction as the change. */
export async function recordChanges(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  actorUserId: string | null,
  changes: readonly Change[],
): Promise<void> {
  for (const c of changes) {
    await client.query(
      // The real clock, not the transaction's start time, so entries made in one change
      // keep the order they were recorded in.
      `INSERT INTO work_item_events (organisation_id, work_item_id, actor_user_id, change,
                                     from_value, to_value, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`,
      [
        organisationId,
        workItemId,
        actorUserId,
        c.change,
        c.from === undefined ? null : JSON.stringify(c.from),
        c.to === undefined ? null : JSON.stringify(c.to),
      ],
    );
  }
}

/** A work item's history, oldest first. */
export async function loadHistory(client: PoolClient, workItemId: string): Promise<TicketChange[]> {
  const { rows } = await client.query<{
    id: string;
    occurred_at: Date;
    actor_id: string | null;
    actor_name: string | null;
    change: TicketChange['change'];
    from_value: unknown;
    to_value: unknown;
  }>(
    `SELECT e.id, e.occurred_at, e.actor_user_id AS actor_id, u.display_name AS actor_name,
            e.change, e.from_value, e.to_value
     FROM work_item_events e LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.work_item_id = $1
     ORDER BY e.occurred_at, e.id`,
    [workItemId],
  );
  // Names recorded for people since deleted show as "Former staff member".
  const person = (v: unknown) =>
    v && typeof v === 'object' && 'id' in v && 'name' in v ? String(v.id) : null;
  const deleted = await deletedUsers(
    client,
    rows.flatMap((r) => [person(r.from_value), person(r.to_value)]),
  );
  const shown = (v: unknown) => {
    const id = person(v);
    return id && deleted.has(id) ? { ...(v as object), name: FORMER_STAFF } : v;
  };
  return rows.map((r) => ({
    id: r.id,
    occurredAt: r.occurred_at.toISOString(),
    actor: r.actor_id ? { id: r.actor_id, displayName: r.actor_name } : null,
    change: r.change,
    from: shown(r.from_value),
    to: shown(r.to_value),
  }));
}
