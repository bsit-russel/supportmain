import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type {
  ChoosableStatus,
  MyPresence,
  PresenceLogEntry,
  PresenceSettings,
  PresenceStatus,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { recordAudit } from '../audit/audit';
import { withOrganisation } from '../db/tenant';
import { chosenStillApplies, effectiveStatus } from './presence';

const DEFAULT_LUNCH_MINUTES = 60;
const LOG_LIMIT = 10;
const LABEL: Record<PresenceStatus, string> = {
  online: 'Online',
  away: 'Away',
  lunch: 'Lunch',
  dnd: 'Do not disturb',
  offline: 'Offline',
};

interface Row {
  user_id: string;
  chosen: 'away' | 'lunch' | 'dnd' | null;
  until: Date | null;
  device_seen_at: Date | null;
  device_idle: boolean | null;
  device_idle_since: Date | null;
  web_active_at: Date | null;
}

/** What a person shows as. */
@Injectable()
export class PresenceService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * A short, in-memory trail of each person's own status changes, for testing and quick
   * checks: the last ten per person, lost on restart, never saved.
   */
  private readonly log = new Map<string, PresenceLogEntry[]>();
  private readonly lastSeen = new Map<string, PresenceStatus>();

  note(userId: string, text: string): void {
    const entries = this.log.get(userId) ?? [];
    entries.push({ at: new Date().toISOString(), text });
    if (entries.length > LOG_LIMIT) entries.splice(0, entries.length - LOG_LIMIT);
    this.log.set(userId, entries);
  }

  recent(userId: string): PresenceLogEntry[] {
    return [...(this.log.get(userId) ?? [])].reverse();
  }

  private track(userId: string, status: PresenceStatus): void {
    const before = this.lastSeen.get(userId);
    if (before === status) return;
    this.lastSeen.set(userId, status);
    this.note(
      userId,
      before ? `Shown as ${LABEL[status]} (was ${LABEL[before]})` : `Shown as ${LABEL[status]}`,
    );
  }

  async lunchMinutes(client: PoolClient): Promise<number> {
    const { rows } = await client.query<{ lunch_minutes: number }>(
      'SELECT lunch_minutes FROM presence_settings',
    );
    return rows[0]?.lunch_minutes ?? DEFAULT_LUNCH_MINUTES;
  }

  settings(organisationId: string): Promise<PresenceSettings> {
    return withOrganisation(this.pool, organisationId, async (client) => ({
      lunchMinutes: await this.lunchMinutes(client),
    }));
  }

  saveSettings(
    organisationId: string,
    actorId: string,
    lunchMinutes: number,
  ): Promise<PresenceSettings> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      await client.query(
        `INSERT INTO presence_settings (organisation_id, lunch_minutes) VALUES ($1, $2)
         ON CONFLICT (organisation_id) DO UPDATE SET lunch_minutes = $2, updated_at = now()`,
        [organisationId, lunchMinutes],
      );
      await recordAudit(client, organisationId, {
        actorUserId: actorId,
        action: 'presence.settings_changed',
        targetType: 'organisation',
        targetId: organisationId,
        details: { lunchMinutes },
      });
      return { lunchMinutes };
    });
  }

  /** Every active person's current status, keyed by user id. */
  everyone(organisationId: string): Promise<Record<string, PresenceStatus>> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<Row>(this.query(''));
      const now = new Date();
      return Object.fromEntries(
        rows.map((r) => {
          const status = this.toStatus(r, now);
          this.track(r.user_id, status);
          return [r.user_id, status];
        }),
      );
    });
  }

  /** The status of one person, with what they could change. */
  async mine(organisationId: string, userId: string): Promise<MyPresence> {
    return withOrganisation(this.pool, organisationId, (client) => this.mineWith(client, userId));
  }

  private async mineWith(client: PoolClient, userId: string): Promise<MyPresence> {
    const { rows } = await client.query<Row>(this.query('AND u.id = $1'), [userId]);
    const row = rows[0];
    const now = new Date();
    const lunch = await client.query<{ used: boolean }>(
      `SELECT lunch_on = (now() AT TIME ZONE $2)::date AS used FROM user_presence WHERE user_id = $1`,
      [userId, this.config.timeZone],
    );
    if (row) this.track(userId, this.toStatus(row, now));
    const live = row ? chosenStillApplies({ chosen: row.chosen, until: row.until, now }) : false;
    return {
      status: row ? this.toStatus(row, now) : 'offline',
      chosen: live ? row!.chosen : null,
      until: live && row!.until ? row!.until.toISOString() : null,
      lunchUsedToday: lunch.rows[0]?.used === true,
      lunchMinutes: await this.lunchMinutes(client),
    };
  }

  /**
   * Picks a status by hand. Online clears it (back to automatic). Lunch lasts the
   * organisation's Lunch time and can be used once a day.
   */
  choose(
    organisationId: string,
    userId: string,
    status: ChoosableStatus,
    minutes?: number,
  ): Promise<MyPresence> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      this.note(
        userId,
        status === 'online'
          ? 'You reset your status'
          : `You chose ${LABEL[status]}${minutes ? ` for ${minutes} minutes` : ''}`,
      );
      if (status === 'lunch') {
        const current = await client.query(
          `SELECT 1 FROM user_presence WHERE user_id = $1 AND status = 'lunch' AND until > now()`,
          [userId],
        );
        if (current.rowCount) return this.mineWith(client, userId);
      }
      if (status === 'online') {
        await client.query(
          `UPDATE user_presence SET status = NULL, until = NULL, updated_at = now()
           WHERE user_id = $1`,
          [userId],
        );
      } else if (status === 'lunch') {
        const minutes = await this.lunchMinutes(client);
        // One atomic step: only succeeds if Lunch has not been used today.
        const { rowCount } = await client.query(
          `INSERT INTO user_presence (organisation_id, user_id, status, until, lunch_on)
           VALUES ($1, $2, 'lunch', now() + make_interval(mins => $3),
                   (now() AT TIME ZONE $4)::date)
           ON CONFLICT (organisation_id, user_id) DO UPDATE
             SET status = 'lunch', until = now() + make_interval(mins => $3),
                 lunch_on = (now() AT TIME ZONE $4)::date, updated_at = now()
           WHERE user_presence.lunch_on IS DISTINCT FROM (now() AT TIME ZONE $4)::date`,
          [organisationId, userId, minutes, this.config.timeZone],
        );
        if (!rowCount) throw new ConflictException('You have already had Lunch today.');
      } else {
        await client.query(
          `INSERT INTO user_presence (organisation_id, user_id, status, until)
           VALUES ($1, $2, $3, CASE WHEN $4::int IS NULL THEN NULL
                                    ELSE now() + make_interval(mins => $4::int) END)
           ON CONFLICT (organisation_id, user_id)
           DO UPDATE SET status = $3, until = EXCLUDED.until, updated_at = now()`,
          [organisationId, userId, status, minutes ?? null],
        );
      }
      return this.mineWith(client, userId);
    });
  }

  /** True while the person is on Do not disturb: web push and desktop pop-ups stay quiet. */
  isDnd(organisationId: string, userId: string): Promise<boolean> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rowCount } = await client.query(
        `SELECT 1 FROM user_presence
         WHERE user_id = $1 AND status = 'dnd' AND (until IS NULL OR until > now())`,
        [userId],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  private toStatus(r: Row, now: Date): PresenceStatus {
    return effectiveStatus({
      now,
      chosen: r.chosen,
      until: r.until,
      deviceSeenAt: r.device_seen_at,
      deviceIdle: r.device_idle === true,
      deviceIdleSince: r.device_idle_since,
      webActiveAt: r.web_active_at,
    });
  }

  private query(where: string): string {
    return `
      SELECT u.id AS user_id, p.status AS chosen, p.until,
             d.seen AS device_seen_at, d.idle AS device_idle,
             d.idle_since AS device_idle_since, w.active AS web_active_at
      FROM users u
      LEFT JOIN user_presence p ON p.organisation_id = u.organisation_id AND p.user_id = u.id
      LEFT JOIN LATERAL (
        -- Across every paired computer: the newest check-in, and idle only if all the
        -- computers that checked in recently are idle.
        SELECT max(last_seen_at) AS seen,
               coalesce(bool_and(idle) FILTER (WHERE last_seen_at > now() - interval '45 seconds'), true) AS idle,
               max(idle_since) FILTER (WHERE last_seen_at > now() - interval '45 seconds') AS idle_since
        FROM desktop_devices
        WHERE user_id = u.id AND revoked_at IS NULL AND last_seen_at IS NOT NULL
      ) d ON true
      LEFT JOIN LATERAL (
        SELECT max(last_seen_at) AS active FROM sessions
        WHERE user_id = u.id AND revoked_at IS NULL AND expires_at > now()
          AND mfa_verified_at IS NOT NULL
      ) w ON true
      WHERE u.status = 'active' ${where}`;
  }
}
