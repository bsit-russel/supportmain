import type { PoolClient } from 'pg';
import { loadAccess } from '../access/access.service';

/**
 * Whether the Visibility table (or team-to-team access) lets the person open this ticket. Used so that nobody is
 * told about, watching or mentioned on a ticket they can't open.
 */
export async function canOpenTicket(
  client: PoolClient,
  userId: string,
  workItemId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ kind: 'service' | 'project'; team: string | null }>(
    `SELECT t.kind, w.team_node_id AS team FROM tickets t
     JOIN work_items w ON w.id = t.work_item_id WHERE t.work_item_id = $1`,
    [workItemId],
  );
  if (!rows[0]) return true;
  return (await loadAccess(client, userId)).mayDoIn('open', rows[0].kind, rows[0].team);
}

/**
 * Who follows a ticket: the people listed as watchers plus the person it is assigned to
 * (who follows it whether or not they are listed). Only people who still work tickets (or are the assignee), and whose account is active or
 * just temporarily locked, are returned.
 */
export async function followerIds(client: PoolClient, workItemId: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT u.id FROM users u
     WHERE u.status IN ('active', 'locked')
       AND (u.id = (SELECT assignee_user_id FROM work_items WHERE id = $1)
            OR (u.id IN (SELECT user_id FROM ticket_watchers WHERE work_item_id = $1)
                AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
                     OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id))))`,
    [workItemId],
  );
  // The assignee always follows; listed watchers only if they may still open this kind.
  const assignee = await client.query<{ id: string | null }>(
    'SELECT assignee_user_id AS id FROM work_items WHERE id = $1',
    [workItemId],
  );
  const ids: string[] = [];
  for (const { id } of rows) {
    if (id === assignee.rows[0]?.id || (await canOpenTicket(client, id, workItemId))) ids.push(id);
  }
  return ids;
}

/** Lists a person as watching a ticket. Does nothing if they already are. */
export async function addWatcher(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  userId: string,
  addedBy: string | null,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO ticket_watchers (organisation_id, work_item_id, user_id, added_by_user_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [organisationId, workItemId, userId, addedBy],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The active people who work tickets (hold a place or a role), picked from the given ids.
 * Used to check that a watcher or an @mention is someone who can see and work tickets.
 */
export async function ticketWorkers(
  client: PoolClient,
  userIds: readonly string[],
  /** Only people who may open this ticket's kind (the Visibility table). */
  forTicket?: string,
): Promise<{ id: string; displayName: string }[]> {
  if (!userIds.length) return [];
  const { rows } = await client.query<{ id: string; displayName: string }>(
    `SELECT u.id, u.display_name AS "displayName" FROM users u
     WHERE u.id = ANY($1::uuid[]) AND u.status = 'active'
       AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
            OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id))`,
    [userIds],
  );
  if (!forTicket) return rows;
  const may: { id: string; displayName: string }[] = [];
  for (const row of rows) if (await canOpenTicket(client, row.id, forTicket)) may.push(row);
  return may;
}
