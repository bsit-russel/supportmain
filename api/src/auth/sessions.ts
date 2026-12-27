import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { recordAudit } from '../audit/audit';
import { withOrganisation } from '../db/tenant';

export const SESSION_COOKIE = 'sm_session';

export interface SessionSettings {
  /**
   * A session ends after this many minutes without activity, for roles that a super admin
   * hasn't given their own time (see the idle_timeouts table).
   */
  idleMinutes: number;
  /** A session ends this many hours after sign-in, however active it is. */
  maxHours: number;
}

export interface SessionMeta {
  ipAddress?: string;
  userAgent?: string;
}

export interface ActiveSession {
  sessionId: string;
  organisationId: string;
  /** Who the app acts as: the signed-in person, or the person being viewed as. */
  userId: string;
  /** Who actually signed in. Differs from userId only while viewing as someone. */
  realUserId: string;
  /** True while a super admin views as someone else: the session is then read-only. */
  viewingAs: boolean;
  /** False until the second factor (authenticator code, or MFA at Microsoft) is confirmed. */
  mfaVerified: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The cookie holds "<organisation id>.<random token>". The organisation ID is not secret; it
 * tells the server which organisation to look in, so the lookup itself runs under row-level
 * security. Only the token's hash is stored.
 */
function parseCookie(value: string | undefined): { organisationId: string; token: string } | null {
  if (!value) return null;
  const [organisationId, token, extra] = value.split('.');
  if (extra !== undefined || !organisationId || !token) return null;
  if (!UUID.test(organisationId) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return { organisationId, token };
}

/** Starts a session for a user (inside withOrganisation). Returns the cookie value. */
export async function createSession(
  client: PoolClient,
  organisationId: string,
  userId: string,
  settings: SessionSettings,
  meta: SessionMeta = {},
  authMethod: 'password' | 'microsoft' = 'password',
  mfaVerified = false,
): Promise<string> {
  // A good moment to record sessions that have quietly run out since anyone last looked.
  await endStaleSessions(client, organisationId, settings.idleMinutes);
  const token = randomBytes(32).toString('base64url');
  await client.query(
    `INSERT INTO sessions (organisation_id, user_id, token_hash, expires_at, ip_address, user_agent,
                           auth_method, mfa_verified_at)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4), $5, $6, $7,
             CASE WHEN $8::boolean THEN now() END)`,
    [
      organisationId,
      userId,
      hashToken(token),
      settings.maxHours,
      meta.ipAddress ?? null,
      meta.userAgent?.slice(0, 500) ?? null,
      authMethod,
      mfaVerified,
    ],
  );
  return `${organisationId}.${token}`;
}

/**
 * Finds the live session for a cookie and marks it as just used. Returns null when the
 * cookie is missing or malformed, or the session is signed out, idle too long, expired, or
 * belongs to a user who is no longer active.
 */
export async function findSession(
  pool: Pool,
  cookie: string | undefined,
  settings: SessionSettings,
  /**
   * False for background checks (live updates, the socket): they find the session without
   * counting as activity, so an unattended browser tab can't keep a session alive.
   */
  touch = true,
): Promise<ActiveSession | null> {
  const parsed = parseCookie(cookie);
  if (!parsed) return null;
  return withOrganisation(pool, parsed.organisationId, async (client) => {
    const { rows } = await client.query<{
      id: string;
      user_id: string;
      view_as_user_id: string | null;
      mfa_verified: boolean;
    }>(
      `UPDATE sessions s SET last_seen_at = CASE WHEN $3::boolean THEN now() ELSE s.last_seen_at END
       FROM users u
       WHERE s.token_hash = $1
         AND u.organisation_id = s.organisation_id AND u.id = s.user_id AND u.status = 'active'
         AND s.revoked_at IS NULL
         AND s.expires_at > now()
         AND s.last_seen_at > now() - make_interval(mins => session_idle_minutes(s.user_id, $2))
       RETURNING s.id, s.user_id, s.view_as_user_id, s.mfa_verified_at IS NOT NULL AS mfa_verified`,
      [hashToken(parsed.token), settings.idleMinutes, touch],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      sessionId: row.id,
      organisationId: parsed.organisationId,
      userId: row.view_as_user_id ?? row.user_id,
      realUserId: row.user_id,
      viewingAs: row.view_as_user_id !== null,
      mfaVerified: row.mfa_verified,
    };
  });
}

/** Signs a session out. Does nothing for a missing or unknown cookie. */
export async function revokeSession(pool: Pool, cookie: string | undefined): Promise<void> {
  const parsed = parseCookie(cookie);
  if (!parsed) return;
  await withOrganisation(pool, parsed.organisationId, (client) =>
    client.query(
      `UPDATE sessions SET revoked_at = now(), end_reason = 'manual'
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashToken(parsed.token)],
    ),
  );
}

/**
 * Closes sessions that have run out (inside withOrganisation): those idle for longer than
 * their person's timeout, and those past their time limit. Each one is recorded in the audit
 * log as a sign-out, with the time it actually ended and why ('timeout' or 'expired'). Only
 * sessions that finished signing in (MFA included) are recorded. With a token hash, only that
 * session is checked. Runs when someone signs in, and when a dead cookie is used.
 */
export async function endStaleSessions(
  client: PoolClient,
  organisationId: string,
  defaultIdleMinutes: number,
  tokenHash?: string,
): Promise<void> {
  const { rows } = await client.query<{
    id: string;
    user_id: string;
    ended_at: Date;
    reason: 'timeout' | 'expired';
    minutes: number;
    ip_address: string | null;
    user_agent: string | null;
  }>(
    `WITH live AS (
       SELECT s.id, s.last_seen_at + make_interval(mins => m.minutes) AS idle_at, s.expires_at,
              m.minutes
       FROM sessions s
       JOIN users u ON u.organisation_id = s.organisation_id AND u.id = s.user_id
                   AND u.status = 'active'
       CROSS JOIN LATERAL (SELECT session_idle_minutes(s.user_id, $1) AS minutes) m
       WHERE s.revoked_at IS NULL AND s.mfa_verified_at IS NOT NULL
         AND ($2::text IS NULL OR s.token_hash = $2)
     )
     UPDATE sessions s
     SET revoked_at = LEAST(live.idle_at, live.expires_at),
         end_reason = CASE WHEN live.idle_at <= live.expires_at THEN 'timeout' ELSE 'expired' END
     FROM live
     WHERE s.id = live.id AND LEAST(live.idle_at, live.expires_at) <= now()
     RETURNING s.id, s.user_id, s.revoked_at AS ended_at, s.end_reason AS reason, live.minutes,
               s.ip_address, s.user_agent`,
    [defaultIdleMinutes, tokenHash ?? null],
  );
  for (const row of rows) {
    await recordAudit(client, organisationId, {
      action: 'sign_out',
      actorUserId: row.user_id,
      targetType: 'session',
      targetId: row.id,
      details:
        row.reason === 'timeout'
          ? { reason: 'timeout', minutes: row.minutes }
          : { reason: 'expired' },
      occurredAt: row.ended_at,
      meta: { ipAddress: row.ip_address ?? undefined, userAgent: row.user_agent ?? undefined },
    });
  }
}

/** How a session ended, when its cookie no longer works. */
export type EndedSession = { reason: 'disabled' } | { reason: 'timeout'; minutes: number } | null;

/**
 * Why a cookie's session no longer works, so the sign-in page can say so instead of a plain
 * "not signed in": the account was disabled or locked, or the session timed out (which is
 * recorded now if it hasn't been). Call it only after findSession failed.
 */
export async function endedSession(
  pool: Pool,
  cookie: string | undefined,
  settings: SessionSettings,
): Promise<EndedSession> {
  const parsed = parseCookie(cookie);
  if (!parsed) return null;
  const tokenHash = hashToken(parsed.token);
  return withOrganisation(pool, parsed.organisationId, async (client) => {
    await endStaleSessions(client, parsed.organisationId, settings.idleMinutes, tokenHash);
    const { rows } = await client.query<{
      status: string;
      end_reason: string | null;
      minutes: number;
    }>(
      `SELECT u.status, s.end_reason, session_idle_minutes(s.user_id, $2) AS minutes
       FROM sessions s JOIN users u ON u.organisation_id = s.organisation_id AND u.id = s.user_id
       WHERE s.token_hash = $1`,
      [tokenHash, settings.idleMinutes],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.status === 'disabled' || row.status === 'locked') return { reason: 'disabled' };
    if (row.end_reason === 'timeout') return { reason: 'timeout', minutes: row.minutes };
    return null;
  });
}

/**
 * How long a session has left before it times out, without counting this check as activity
 * (so an idle browser tab can ask without keeping itself signed in). Null when the session
 * no longer works.
 */
export async function idleSecondsLeft(
  pool: Pool,
  cookie: string | undefined,
  settings: SessionSettings,
): Promise<number | null> {
  const parsed = parseCookie(cookie);
  if (!parsed) return null;
  return withOrganisation(pool, parsed.organisationId, async (client) => {
    const { rows } = await client.query<{ seconds: number }>(
      `SELECT floor(extract(epoch FROM
                LEAST(s.last_seen_at + make_interval(mins => session_idle_minutes(s.user_id, $2)),
                      s.expires_at) - now()))::int AS seconds
       FROM sessions s JOIN users u ON u.organisation_id = s.organisation_id AND u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND u.status = 'active'`,
      [hashToken(parsed.token), settings.idleMinutes],
    );
    const seconds = rows[0]?.seconds;
    return seconds === undefined || seconds <= 0 ? null : seconds;
  });
}

/** The inactivity limit, in minutes, for a person (inside withOrganisation). */
export async function idleMinutesFor(
  client: PoolClient,
  userId: string,
  settings: SessionSettings,
): Promise<number> {
  const { rows } = await client.query<{ minutes: number }>(
    'SELECT session_idle_minutes($1, $2) AS minutes',
    [userId, settings.idleMinutes],
  );
  return rows[0]!.minutes;
}
