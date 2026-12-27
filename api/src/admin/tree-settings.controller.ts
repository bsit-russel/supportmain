import { BadRequestException, Body, Controller, Get, Inject, Put, UseGuards } from '@nestjs/common';
import type { TreeSettings } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { actorOf, recordAudit } from '../audit/audit';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

const body = z.object({ coordinatorTeamSize: z.number().int().min(1).max(1000) });

async function read(client: PoolClient): Promise<TreeSettings> {
  const { rows } = await client.query<TreeSettings>(
    'SELECT coordinator_team_size AS "coordinatorTeamSize" FROM organisations',
  );
  return rows[0]!;
}

/**
 * Settings for departments and teams. Anyone signed in can read them (the teams screen needs
 * them); only super admins can change them.
 */
@Controller()
@UseGuards(SignedInGuard)
export class TreeSettingsController {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  @Get('tree-settings')
  get(@CurrentSession() s: ActiveSession): Promise<TreeSettings> {
    return withOrganisation(this.pool, s.organisationId, read);
  }

  @Put('admin/tree-settings')
  @UseGuards(PermissionGuard)
  @RequirePermission('organisation.configure')
  update(@CurrentSession() s: ActiveSession, @Body() input: unknown): Promise<TreeSettings> {
    const parsed = body.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Use a whole number from 1 to 1,000.');
    const size = parsed.data.coordinatorTeamSize;
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const before = await read(client);
      if (before.coordinatorTeamSize !== size) {
        await client.query('UPDATE organisations SET coordinator_team_size = $1', [size]);
        await recordAudit(client, s.organisationId, {
          action: 'tree_settings.changed',
          ...actorOf(s),
          targetType: 'organisation',
          targetId: s.organisationId,
          details: {
            setting: 'coordinatorTeamSize',
            from: String(before.coordinatorTeamSize),
            to: String(size),
          },
        });
      }
      return read(client);
    });
  }
}
