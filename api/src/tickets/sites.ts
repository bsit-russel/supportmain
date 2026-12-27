import type { PoolClient } from 'pg';

/**
 * The site a ticket gets by itself: when its requester is a contact of exactly one active
 * site, that one. More than one, or none, leaves it empty for the
 * agent to choose.
 */
export async function onlySiteOf(
  client: PoolClient,
  requesterId: string | null,
): Promise<string | null> {
  if (!requesterId) return null;
  const { rows } = await client.query<{ id: string }>(
    `SELECT st.id FROM site_contacts sc JOIN company_sites st ON st.id = sc.site_id
     WHERE sc.requester_id = $1 AND st.archived_at IS NULL LIMIT 2`,
    [requesterId],
  );
  return rows.length === 1 ? rows[0]!.id : null;
}

/** The customer a ticket is for: a project ticket's own, else its requester's. */
export async function ticketCompanyId(client: PoolClient, id: string): Promise<string | null> {
  const { rows } = await client.query<{ company_id: string | null }>(
    `SELECT COALESCE(t.company_id, rq.company_id) AS company_id
     FROM tickets t JOIN work_items w ON w.id = t.work_item_id
     LEFT JOIN requesters rq ON rq.id = w.requester_id
     WHERE t.work_item_id = $1`,
    [id],
  );
  return rows[0]?.company_id ?? null;
}

/**
 * Keeps a ticket's site in step after its customer or requester changed: a site that is not
 * the new customer's goes, and an empty one fills in by itself when the requester has exactly
 * one site.
 */
export async function settleSite(client: PoolClient, id: string): Promise<void> {
  const company = await ticketCompanyId(client, id);
  const { rows } = await client.query<{ site_id: string | null; requester_id: string | null }>(
    `SELECT t.site_id, w.requester_id FROM tickets t JOIN work_items w ON w.id = t.work_item_id
     WHERE t.work_item_id = $1`,
    [id],
  );
  const current = rows[0];
  if (!current) return;
  let site = current.site_id;
  if (site) {
    const ok = await client.query('SELECT 1 FROM company_sites WHERE id = $1 AND company_id = $2', [
      site,
      company,
    ]);
    if (ok.rowCount === 0) site = null;
  }
  if (!site) site = await onlySiteOf(client, current.requester_id);
  if (site && company) {
    const ok = await client.query('SELECT 1 FROM company_sites WHERE id = $1 AND company_id = $2', [
      site,
      company,
    ]);
    if (ok.rowCount === 0) site = null;
  }
  if (site !== current.site_id) {
    await client.query('UPDATE tickets SET site_id = $2 WHERE work_item_id = $1', [id, site]);
  }
}
