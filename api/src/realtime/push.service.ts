import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import webpush from 'web-push';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { desktopAppWatching } from '../desktop/watching';
import { PresenceService } from '../presence/presence.service';

/** What a push message carries (shown by the service worker). */
export interface PushPayload {
  title: string;
  body: string;
  /** The page to open when it is clicked, such as /tickets/T-12. */
  url: string;
}

/**
 * Browsers only ever give out addresses on their own push services. Subscriptions are
 * accepted only for those, so the server can't be pointed at some other address.
 */
const PUSH_HOSTS = [
  '.googleapis.com',
  '.mozilla.com',
  '.apple.com',
  '.windows.com',
  '.microsoft.com',
];

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && PUSH_HOSTS.some((h) => url.hostname.endsWith(h));
  } catch {
    return false;
  }
}

/** Sends push messages to the browsers a person has allowed (web push, VAPID). */
@Injectable()
export class PushService {
  private readonly log = new Logger('Push');

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly presence: PresenceService,
  ) {
    if (config.push) {
      webpush.setVapidDetails(config.push.subject, config.push.publicKey, config.push.privateKey);
    }
  }

  get enabled(): boolean {
    return this.config.push !== null;
  }

  get publicKey(): string | null {
    return this.config.push?.publicKey ?? null;
  }

  async subscribe(
    organisationId: string,
    userId: string,
    sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string },
  ): Promise<void> {
    await withOrganisation(this.pool, organisationId, async (client) => {
      // The same browser can be used by someone else later: the newest owner wins.
      await client.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [sub.endpoint]);
      await client.query(
        `INSERT INTO push_subscriptions (organisation_id, user_id, endpoint, p256dh, auth, user_agent)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [organisationId, userId, sub.endpoint, sub.p256dh, sub.auth, sub.userAgent ?? null],
      );
    });
  }

  async unsubscribe(organisationId: string, userId: string, endpoint: string): Promise<void> {
    await withOrganisation(this.pool, organisationId, (client) =>
      client.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [
        endpoint,
        userId,
      ]),
    );
  }

  /** Sends to every browser the person has allowed. Failures are logged, never thrown. */
  async send(organisationId: string, userId: string, payload: PushPayload): Promise<void> {
    if (!this.config.push) return;
    try {
      // Do not disturb also silences browser push.
      if (await this.presence.isDnd(organisationId, userId)) return;
      // The desktop app shows its own card, so don't pop up
      // twice. An app on a locked or idle computer doesn't count: its card waits, and the
      // push may be the only thing that reaches them (on a phone, say).
      const onDesktop = await withOrganisation(this.pool, organisationId, (client) =>
        desktopAppWatching(client, userId),
      );
      if (onDesktop) return;
      const subs = await withOrganisation(this.pool, organisationId, async (client) => {
        // Only people who are still signed in get alerts: after sign-out (or an idle
        // sign-out) nothing is sent to the browser, which may be a shared computer.
        const live = await client.query(
          `SELECT 1 FROM sessions s
           WHERE s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
             AND s.mfa_verified_at IS NOT NULL
             AND s.last_seen_at > now() - make_interval(mins => session_idle_minutes(s.user_id, $2))
           LIMIT 1`,
          [userId, this.config.session.idleMinutes],
        );
        if (!live.rowCount) return [];
        const { rows } = await client.query<{
          id: string;
          endpoint: string;
          p256dh: string;
          auth: string;
        }>('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [
          userId,
        ]);
        return rows;
      });
      const gone: string[] = [];
      await Promise.all(
        subs.map(async (sub) => {
          try {
            await webpush.sendNotification(
              { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
              JSON.stringify(payload),
              { TTL: 3600 },
            );
          } catch (error) {
            const status = (error as { statusCode?: number }).statusCode;
            // The browser has dropped the subscription: forget it.
            if (status === 404 || status === 410) gone.push(sub.id);
            else this.log.warn(`Push failed (${status ?? 'no answer'}).`);
          }
        }),
      );
      if (gone.length) {
        await withOrganisation(this.pool, organisationId, (client) =>
          client.query('DELETE FROM push_subscriptions WHERE id = ANY($1::uuid[])', [gone]),
        );
      }
    } catch (error) {
      this.log.warn(`Push failed: ${String(error)}`);
    }
  }
}
