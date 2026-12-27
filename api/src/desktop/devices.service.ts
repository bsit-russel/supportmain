import { createHash, randomBytes, randomInt } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { DesktopDeviceView, DesktopPairCode } from '@supportmain/shared';
import type { Pool } from 'pg';
import { recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { PresenceService } from '../presence/presence.service';
import { withOrganisation } from '../db/tenant';
import { DEVICE_ONLINE_MS } from '../presence/presence';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_MINUTES = 10;
/** Letters and digits that can't be mistaken for each other when read out or typed. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface DeviceIdentity {
  deviceId: string;
  organisationId: string;
  userId: string;
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');

/** "ABCDE-FGHJK" without the dash, upper case, so typing it either way works. */
export function normaliseCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}

export function newCode(): string {
  let raw = '';
  for (let i = 0; i < 10; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return raw;
}

/** At most this many pairing attempts per minute, from anywhere: the code space is large. */
class Limiter {
  private hits: number[] = [];
  constructor(private readonly perMinute: number) {}
  take(): boolean {
    const now = Date.now();
    this.hits = this.hits.filter((t) => now - t < 60_000);
    if (this.hits.length >= this.perMinute) return false;
    this.hits.push(now);
    return true;
  }
}

/**
 * Desktop companion apps. The person asks for a one-time code
 * in the web app and types it into the app, which swaps it for a device token. The token is
 * "<organisation id>.<random>", only its hash is stored, and it is good for the notification
 * feed, marking the person's own notifications read and their own status, nothing else.
 */
@Injectable()
export class DevicesService {
  private readonly limiter = new Limiter(300);
  private readonly perIp = new Map<string, Limiter>();

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly presence: PresenceService,
  ) {}

  async createCode(s: ActiveSession): Promise<DesktopPairCode> {
    const code = newCode();
    const expiresAt = await withOrganisation(this.pool, s.organisationId, async (client) => {
      // One live code per person at a time.
      await client.query('DELETE FROM desktop_pair_codes WHERE user_id = $1', [s.userId]);
      const { rows } = await client.query<{ expires_at: Date }>(
        `INSERT INTO desktop_pair_codes (organisation_id, user_id, code_hash, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(mins => $4)) RETURNING expires_at`,
        [s.organisationId, s.userId, sha(code), CODE_MINUTES],
      );
      return rows[0]!.expires_at;
    });
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt: expiresAt.toISOString() };
  }

  /** Swaps a valid code for a device token. Used by the app, which is not signed in. */
  async claim(code: string, name: string, ip = 'unknown'): Promise<{ token: string }> {
    // 20 tries a minute from one address, and a much higher ceiling for everyone together, so
    // one noisy client can't stop other people pairing.
    if (this.perIp.size > 5000) this.perIp.clear();
    let mine = this.perIp.get(ip);
    if (!mine) this.perIp.set(ip, (mine = new Limiter(20)));
    if (!mine.take() || !this.limiter.take())
      throw new HttpException('Try again in a minute.', HttpStatus.TOO_MANY_REQUESTS);
    const org = await this.pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    const organisationId = org.rows[0]?.id;
    if (!organisationId) throw new BadRequestException('That code did not work.');
    const token = randomBytes(32).toString('base64url');
    const ok = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ user_id: string }>(
        `DELETE FROM desktop_pair_codes WHERE code_hash = $1 AND expires_at > now()
         RETURNING user_id`,
        [sha(normaliseCode(code))],
      );
      const userId = rows[0]?.user_id;
      if (!userId) return false;
      const device = await client.query<{ id: string }>(
        `INSERT INTO desktop_devices (organisation_id, user_id, name, token_hash)
         SELECT $1, u.id, $3, $4 FROM users u WHERE u.id = $2 AND u.status = 'active'
         RETURNING id`,
        [organisationId, userId, name, sha(token)],
      );
      if (!device.rows[0]) return false;
      await recordAudit(client, organisationId, {
        action: 'desktop.paired',
        actorUserId: userId,
        targetType: 'user',
        targetId: userId,
        details: { device: name },
      });
      return true;
    });
    if (!ok) throw new BadRequestException('That code did not work. Ask for a new one.');
    return { token: `${organisationId}.${token}` };
  }

  /** The device behind a token, or null (unknown, unpaired, or its person is disabled). */
  async authenticate(header: string | undefined): Promise<DeviceIdentity | null> {
    const match = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i.exec(header ?? '');
    if (!match || !UUID.test(match[1]!)) return null;
    const organisationId = match[1]!;
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string; user_id: string }>(
        `SELECT d.id, d.user_id FROM desktop_devices d
         JOIN users u ON u.organisation_id = d.organisation_id AND u.id = d.user_id
         WHERE d.token_hash = $1 AND d.revoked_at IS NULL AND u.status = 'active'`,
        [sha(match[2]!)],
      );
      const row = rows[0];
      return row ? { deviceId: row.id, organisationId, userId: row.user_id } : null;
    });
  }

  /** The app is alive: note it (and whether the computer is idle). */
  async checkIn(d: DeviceIdentity, idle: boolean): Promise<void> {
    const was = await withOrganisation(this.pool, d.organisationId, async (client) => {
      const { rows } = await client.query<{ was_idle: boolean | null }>(
        `WITH old AS (SELECT idle FROM desktop_devices WHERE id = $1),
         upd AS (
           UPDATE desktop_devices
           SET last_seen_at = now(), idle = $2,
               idle_since = CASE WHEN NOT $2 THEN NULL WHEN idle THEN coalesce(idle_since, now())
                                 ELSE now() END
           WHERE id = $1 RETURNING id)
         SELECT (SELECT idle FROM old) AS was_idle FROM upd`,
        [d.deviceId, idle],
      );
      return rows[0]?.was_idle ?? null;
    });
    if (was !== null && was !== idle) {
      this.presence.note(
        d.userId,
        idle
          ? 'Your computer reported away (locked, screen off or idle)'
          : 'Your computer reported active again',
      );
    }
  }

  async list(s: ActiveSession): Promise<DesktopDeviceView[]> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        name: string;
        created_at: Date;
        last_seen_at: Date | null;
      }>(
        `SELECT id, name, created_at, last_seen_at FROM desktop_devices
         WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at`,
        [s.userId],
      );
      const now = Date.now();
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        createdAt: r.created_at.toISOString(),
        lastSeenAt: r.last_seen_at?.toISOString() ?? null,
        online: r.last_seen_at !== null && now - r.last_seen_at.getTime() <= DEVICE_ONLINE_MS,
      }));
    });
  }

  /** Unpairs a device: its owner from the web app, or the app itself (pass its own id). */
  async revoke(organisationId: string, userId: string, id: string): Promise<void> {
    if (!UUID.test(id)) throw new NotFoundException('No such device.');
    await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `UPDATE desktop_devices SET revoked_at = now()
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING name`,
        [id, userId],
      );
      if (!rows[0]) throw new NotFoundException('No such device.');
      await recordAudit(client, organisationId, {
        action: 'desktop.unpaired',
        actorUserId: userId,
        targetType: 'user',
        targetId: userId,
        details: { device: rows[0].name },
      });
    });
  }
}
