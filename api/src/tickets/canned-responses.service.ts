import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { CannedResponseView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

const NOT_FOUND = 'That canned response does not exist.';
const NO_PERMISSION = 'You do not have permission to do that.';

export interface CannedResponseInput {
  title: string;
  body: string;
  shared: boolean;
}

interface Row {
  id: string;
  title: string;
  body: string;
  owner_user_id: string | null;
}

/** Whether the person may manage shared canned responses (managers and up, coordinators). */
export function canManageShared(access: Access): boolean {
  return access.can('responses.manage') || access.nodesWhere('responses.manage').length > 0;
}

/**
 * Canned responses: saved reply texts. Shared ones are for everyone who works tickets; personal
 * ones are visible only to their owner.
 */
@Injectable()
export class CannedResponsesService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work).catch((error: unknown) => {
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictException('A canned response with that title already exists.');
      }
      throw error;
    });
  }

  private view(row: Row, s: ActiveSession, access: Access): CannedResponseView {
    const shared = row.owner_user_id === null;
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      shared,
      editable: shared ? canManageShared(access) : row.owner_user_id === s.userId,
    };
  }

  /** Shared responses first, then the person's own; each by title. Others' personal ones never show. */
  list(s: ActiveSession, access: Access): Promise<CannedResponseView[]> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<Row>(
        `SELECT id, title::text AS title, body, owner_user_id FROM canned_responses
         WHERE owner_user_id IS NULL OR owner_user_id = $1
         ORDER BY (owner_user_id IS NOT NULL), title`,
        [s.userId],
      );
      return rows.map((r) => this.view(r, s, access));
    });
  }

  create(
    s: ActiveSession,
    access: Access,
    input: CannedResponseInput,
  ): Promise<CannedResponseView> {
    if (input.shared && !canManageShared(access)) throw new ForbiddenException(NO_PERMISSION);
    return this.run(s, async (client) => {
      const { rows } = await client.query<Row>(
        `INSERT INTO canned_responses (organisation_id, owner_user_id, title, body)
         VALUES ($1, $2, $3, $4)
         RETURNING id, title::text AS title, body, owner_user_id`,
        [s.organisationId, input.shared ? null : s.userId, input.title, input.body],
      );
      const row = rows[0]!;
      if (input.shared) await this.audit(client, s, 'canned_response.created', row);
      return this.view(row, s, access);
    });
  }

  update(
    s: ActiveSession,
    access: Access,
    id: string,
    input: Omit<CannedResponseInput, 'shared'>,
  ): Promise<CannedResponseView> {
    return this.run(s, async (client) => {
      await this.load(client, s, access, id);
      const { rows } = await client.query<Row>(
        `UPDATE canned_responses SET title = $2, body = $3, updated_at = now() WHERE id = $1
         RETURNING id, title::text AS title, body, owner_user_id`,
        [id, input.title, input.body],
      );
      const row = rows[0]!;
      if (row.owner_user_id === null) await this.audit(client, s, 'canned_response.updated', row);
      return this.view(row, s, access);
    });
  }

  remove(s: ActiveSession, access: Access, id: string): Promise<void> {
    return this.run(s, async (client) => {
      const row = await this.load(client, s, access, id);
      await client.query('DELETE FROM canned_responses WHERE id = $1', [id]);
      if (row.owner_user_id === null) await this.audit(client, s, 'canned_response.deleted', row);
    });
  }

  /** Finds a response the person may change: a missing or someone else's personal one is "not found". */
  private async load(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    id: string,
  ): Promise<Row> {
    const { rows } = await client.query<Row>(
      `SELECT id, title::text AS title, body, owner_user_id FROM canned_responses
       WHERE id = $1 AND (owner_user_id IS NULL OR owner_user_id = $2) FOR UPDATE`,
      [id, s.userId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException(NOT_FOUND);
    if (row.owner_user_id === null && !canManageShared(access)) {
      throw new ForbiddenException(NO_PERMISSION);
    }
    return row;
  }

  private audit(
    client: PoolClient,
    s: ActiveSession,
    action: 'canned_response.created' | 'canned_response.updated' | 'canned_response.deleted',
    row: Row,
  ): Promise<void> {
    return recordAudit(client, s.organisationId, {
      action,
      ...actorOf(s),
      targetType: 'organisation',
      targetId: s.organisationId,
      details: { responseId: row.id, title: row.title },
    });
  }
}
