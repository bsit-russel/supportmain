import {
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { SessionView } from '@supportmain/shared';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { actorOf, recordAudit } from '../audit/audit';
import { withOrganisation } from '../db/tenant';
import { CurrentSession, SignedInGuard } from './session.guard';
import type { ActiveSession } from './sessions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "Your sessions": where you are signed in, with a way to sign any of them out. */
@Controller('sessions')
@UseGuards(SignedInGuard)
export class MySessionsController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Live sessions only: not signed out, not past their limit and not idle too long. */
  private readonly LIVE = `s.revoked_at IS NULL AND s.expires_at > now()
    AND s.last_seen_at > now() - make_interval(mins => session_idle_minutes(s.user_id, $2))`;

  @Get()
  list(@CurrentSession() session: ActiveSession): Promise<SessionView[]> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rows } = await client.query<SessionView>(
        `SELECT s.id, s.created_at AS "createdAt", s.last_seen_at AS "lastSeenAt",
                s.expires_at AS "expiresAt", s.ip_address AS "ipAddress",
                s.user_agent AS "userAgent", s.auth_method AS "authMethod",
                s.id = $3 AS current
         FROM sessions s
         WHERE s.user_id = $1 AND ${this.LIVE}
         ORDER BY s.id = $3 DESC, s.last_seen_at DESC`,
        [session.userId, this.config.session.idleMinutes, session.sessionId],
      );
      return rows;
    });
  }

  /** Signs out one of your sessions (on another device, or this one). */
  @Post(':id/sign-out')
  @HttpCode(204)
  async signOut(@CurrentSession() session: ActiveSession, @Param('id') id: string): Promise<void> {
    if (!UUID.test(id)) throw new NotFoundException('That session does not exist.');
    await withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
        [id, session.userId],
      );
      if (!rowCount) throw new NotFoundException('That session does not exist.');
      await recordAudit(client, session.organisationId, {
        action: 'session.signed_out',
        ...actorOf(session),
        targetType: 'session',
        targetId: id,
      });
    });
  }

  /** Signs out every session of yours except this one. */
  @Post('sign-out-others')
  @HttpCode(204)
  async signOutOthers(@CurrentSession() session: ActiveSession): Promise<void> {
    await withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL',
        [session.userId, session.sessionId],
      );
      await recordAudit(client, session.organisationId, {
        action: 'sessions.signed_out_others',
        ...actorOf(session),
        details: { count: rowCount ?? 0 },
      });
    });
  }
}
