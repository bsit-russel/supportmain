import type { PoolClient } from 'pg';

/**
 * The ticket types a new organisation starts with: a short list that covers most support
 * work. Admins can change them later, and the fuller
 * ITIL set (Incident, Problem, Change) will be offered to add from the settings.
 */
export const DEFAULT_TICKET_TYPES = ['Question', 'Service request', 'Fault'];

/** Gives a new organisation its starting ticket types. Run inside withOrganisation. */
export async function addDefaultTicketTypes(
  client: PoolClient,
  organisationId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO ticket_types (organisation_id, name, position)
     SELECT $1, name, position FROM unnest($2::text[]) WITH ORDINALITY AS t(name, position)
     ON CONFLICT DO NOTHING`,
    [organisationId, DEFAULT_TICKET_TYPES],
  );
  // The built-in Project type, last in the list: only admins, managers and coordinators can
  // use it, and it can't be renamed or retired.
  await client.query(
    `INSERT INTO ticket_types (organisation_id, name, position, is_project)
     SELECT $1, 'Project',
            (SELECT COALESCE(max(position), 0) + 1 FROM ticket_types WHERE organisation_id = $1),
            true
     WHERE NOT EXISTS (SELECT 1 FROM ticket_types WHERE organisation_id = $1 AND is_project)
     ON CONFLICT DO NOTHING`,
    [organisationId],
  );
}
