import { BadRequestException, Body, Controller, Get, Inject, Put, UseGuards } from '@nestjs/common';
import type { IdleRole, IdleTimeoutSettings } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { actorOf, recordAudit } from '../audit/audit';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

export const IDLE_ROLES: readonly IdleRole[] = [
  'global_admin',
  'c_level',
  'executive',
  'lead',
  'team_lead',
  'coordinator',
  'member',
];

const minutes = z.number().int().min(5).max(1440).nullable();
const body = z.object({
  roles: z.object({
    global_admin: minutes,
    c_level: minutes,
    executive: minutes,
    lead: minutes,
    team_lead: minutes,
    coordinator: minutes,
    member: minutes,
  }),
});

/**
 * Sign-out after inactivity: how many minutes each role can be idle. Super admins only.
 * Someone with several roles gets the shortest time (see session_idle_minutes).
 */
@Controller('admin/idle-timeouts')
@UseGuards(SignedInGuard, PermissionGuard)
export class IdleTimeoutsController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermission('organisation.configure')
  get(@CurrentSession() s: ActiveSession): Promise<IdleTimeoutSettings> {
    return withOrganisation(this.pool, s.organisationId, (client) => this.read(client));
  }

  @Put()
  @RequirePermission('organisation.configure')
  update(@CurrentSession() s: ActiveSession, @Body() input: unknown): Promise<IdleTimeoutSettings> {
    const parsed = body.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException('Each time must be between 5 and 1,440 minutes, or blank.');
    }
    const wanted = parsed.data.roles;
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const before = await this.read(client);
      for (const role of IDLE_ROLES) {
        const from = before.roles[role];
        const to = wanted[role];
        if (from === to) continue;
        if (to === null) {
          await client.query('DELETE FROM idle_timeouts WHERE role = $1', [role]);
        } else {
          await client.query(
            `INSERT INTO idle_timeouts (organisation_id, role, minutes) VALUES ($1, $2, $3)
             ON CONFLICT (organisation_id, role)
             DO UPDATE SET minutes = EXCLUDED.minutes, updated_at = now()`,
            [s.organisationId, role, to],
          );
        }
        const label = (value: number | null) =>
          value === null ? `${before.defaultMinutes} min (default)` : `${value} min`;
        await recordAudit(client, s.organisationId, {
          action: 'idle_timeout.changed',
          ...actorOf(s),
          targetType: 'organisation',
          targetId: s.organisationId,
          details: { idleRole: role, from: label(from), to: label(to) },
        });
      }
      return this.read(client);
    });
  }

  private async read(client: PoolClient): Promise<IdleTimeoutSettings> {
    const { rows } = await client.query<{ role: IdleRole; minutes: number }>(
      'SELECT role, minutes FROM idle_timeouts',
    );
    const roles = Object.fromEntries(
      IDLE_ROLES.map((role) => [role, rows.find((r) => r.role === role)?.minutes ?? null]),
    ) as Record<IdleRole, number | null>;
    return { defaultMinutes: this.config.session.idleMinutes, roles };
  }
}
