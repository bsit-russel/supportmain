import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { TicketTypeAdminList, TicketTypeAdminView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

/** The standard ITIL types an admin can add from a menu. */
export const ITIL_TYPES = ['Incident', 'Problem', 'Change'] as const;

const NOT_FOUND = 'That ticket type does not exist.';
const BUILT_IN = 'Project is built in: it can’t be renamed or retired.';

/** Ticket type settings, for super admins: add, rename, reorder and retire. */
@Injectable()
export class TicketTypesService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    // Two admins adding the same name at once: the database stops the second one.
    return withOrganisation(this.pool, s.organisationId, work).catch((error: unknown) => {
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictException('A ticket type with that name already exists.');
      }
      throw error;
    });
  }

  private async read(client: PoolClient): Promise<TicketTypeAdminList> {
    const { rows } = await client.query<TicketTypeAdminView>(
      `SELECT tt.id, tt.name::text AS name, tt.retired_at IS NOT NULL AS retired,
              tt.is_project AS "builtIn",
              (SELECT count(*)::int FROM tickets t WHERE t.type_id = tt.id) AS tickets
       FROM ticket_types tt
       ORDER BY (tt.retired_at IS NOT NULL), tt.position, tt.name`,
    );
    const have = new Set(rows.map((r) => r.name.toLowerCase()));
    return {
      types: rows,
      suggestions: ITIL_TYPES.filter((t) => !have.has(t.toLowerCase())),
    };
  }

  list(s: ActiveSession): Promise<TicketTypeAdminList> {
    return this.run(s, (client) => this.read(client));
  }

  /** Adds a type at the end of the list; a retired type of the same name is brought back. */
  add(s: ActiveSession, rawName: string): Promise<TicketTypeAdminList> {
    const name = rawName.trim();
    if (name.toLowerCase() === 'project') {
      throw new ConflictException('Project is built in and already on the list.');
    }
    return this.run(s, async (client) => {
      const existing = await client.query<{ id: string; retired: boolean }>(
        'SELECT id, retired_at IS NOT NULL AS retired FROM ticket_types WHERE name = $1',
        [name],
      );
      const found = existing.rows[0];
      if (found && !found.retired) {
        throw new ConflictException('A ticket type with that name already exists.');
      }
      const { rows } = await client.query<{ next: number }>(
        `SELECT COALESCE(max(position), 0) + 1 AS next FROM ticket_types WHERE retired_at IS NULL`,
      );
      const position = rows[0]!.next;
      let id: string;
      if (found) {
        id = found.id;
        await client.query(
          'UPDATE ticket_types SET retired_at = NULL, position = $2 WHERE id = $1',
          [id, position],
        );
      } else {
        const created = await client.query<{ id: string }>(
          `INSERT INTO ticket_types (organisation_id, name, position)
           VALUES ($1, $2, $3) RETURNING id`,
          [s.organisationId, name, position],
        );
        id = created.rows[0]!.id;
      }
      await recordAudit(client, s.organisationId, {
        action: found ? 'ticket_type.restored' : 'ticket_type.created',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: { typeId: id, name },
      });
      return this.read(client);
    });
  }

  rename(s: ActiveSession, id: string, rawName: string): Promise<TicketTypeAdminList> {
    const name = rawName.trim();
    return this.run(s, async (client) => {
      const { rows } = await client.query<{ name: string; is_project: boolean }>(
        'SELECT name::text AS name, is_project FROM ticket_types WHERE id = $1 FOR UPDATE',
        [id],
      );
      const before = rows[0];
      if (!before) throw new NotFoundException(NOT_FOUND);
      if (before.is_project) throw new BadRequestException(BUILT_IN);
      if (before.name !== name) {
        await client.query('UPDATE ticket_types SET name = $2 WHERE id = $1', [id, name]);
        await recordAudit(client, s.organisationId, {
          action: 'ticket_type.renamed',
          ...actorOf(s),
          targetType: 'organisation',
          targetId: s.organisationId,
          details: { typeId: id, from: before.name, to: name },
        });
      }
      return this.read(client);
    });
  }

  /** Retiring keeps the type on old tickets but stops it being offered; restoring undoes it. */
  setRetired(s: ActiveSession, id: string, retired: boolean): Promise<TicketTypeAdminList> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<{
        name: string;
        retired: boolean;
        is_project: boolean;
      }>(
        `SELECT name::text AS name, retired_at IS NOT NULL AS retired, is_project
         FROM ticket_types WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const type = rows[0];
      if (!type) throw new NotFoundException(NOT_FOUND);
      if (type.is_project) throw new BadRequestException(BUILT_IN);
      if (type.retired !== retired) {
        if (retired) {
          await client.query('UPDATE ticket_types SET retired_at = now() WHERE id = $1', [id]);
        } else {
          const next = await client.query<{ next: number }>(
            `SELECT COALESCE(max(position), 0) + 1 AS next FROM ticket_types WHERE retired_at IS NULL`,
          );
          await client.query(
            'UPDATE ticket_types SET retired_at = NULL, position = $2 WHERE id = $1',
            [id, next.rows[0]!.next],
          );
        }
        await recordAudit(client, s.organisationId, {
          action: retired ? 'ticket_type.retired' : 'ticket_type.restored',
          ...actorOf(s),
          targetType: 'organisation',
          targetId: s.organisationId,
          details: { typeId: id, name: type.name },
        });
      }
      return this.read(client);
    });
  }

  /** Saves the order of the active types; the ids must be exactly the active types. */
  reorder(s: ActiveSession, ids: string[]): Promise<TicketTypeAdminList> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM ticket_types WHERE retired_at IS NULL FOR UPDATE',
      );
      const active = new Set(rows.map((r) => r.id));
      if (
        new Set(ids).size !== ids.length ||
        ids.length !== active.size ||
        !ids.every((i) => active.has(i))
      ) {
        throw new BadRequestException('The list changed. Reload the page and try again.');
      }
      await client.query(
        `UPDATE ticket_types tt SET position = o.position
         FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, position) WHERE tt.id = o.id`,
        [ids],
      );
      await recordAudit(client, s.organisationId, {
        action: 'ticket_type.reordered',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: {},
      });
      return this.read(client);
    });
  }
}
