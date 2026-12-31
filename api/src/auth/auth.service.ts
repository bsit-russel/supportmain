import { Inject, Injectable } from '@nestjs/common';
import type { AuditAction, AuthUser, MeResponse, MfaState } from '@supportmain/shared';
import { recordAudit } from '../audit/audit';
import type { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { sendOrganisationJobOnce } from '../jobs/jobs';
import { JOB_QUEUE } from '../jobs/jobs.module';
import { QUEUES } from '../jobs/queue';
import { clearFailedAttempts, lockMinutesLeft, recordFailedAttempt } from './lockout';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';
import { MicrosoftSignIn } from './microsoft';
import {
  completePasswordReset,
  isResetLinkUsable,
  RESET_COOLDOWN_SECONDS,
  type CompleteResetResult,
} from './password-reset';
import { verifyPassword } from './passwords';
import {
  createSession,
  findSession,
  revokeSession,
  type ActiveSession,
  type SessionMeta,
  endedSession,
  idleMinutesFor,
  idleSecondsLeft,
  type EndedSession,
} from './sessions';

export type SignInResult =
  | { status: 'ok'; cookie: string; user: AuthUser; mfa: MfaState }
  /** Wrong email or password, no password set, or account not active: one answer for all. */
  | { status: 'invalid' }
  /** Too many wrong passwords: refused until the lock ends or an admin clears it. */
  | { status: 'locked'; minutesLeft: number }
  /** Right password, but an admin has disabled the account (said only after a right password). */
  | { status: 'disabled' };

@Injectable()
export class AuthService {
  private microsoftCache: { key: string; signIn: MicrosoftSignIn } | null = null;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JOB_QUEUE) private readonly boss: PgBoss,
    @Inject(RUNTIME_SETTINGS) private readonly runtime: RuntimeSettings,
  ) {}

  /**
   * "Sign in with Microsoft", or null when Microsoft 365 is not set up or sign-in is not
   * switched on. Looked up each time, because the setup wizard can change it while running.
   */
  async microsoft(): Promise<MicrosoftSignIn | null> {
    const settings = await this.runtime.microsoft();
    if (!settings?.signInEnabled) return null;
    const desk = (await this.runtime.site()).desk;
    const key = `${settings.tenantId}|${settings.clientId}|${settings.clientSecret}|${desk}`;
    if (this.microsoftCache?.key !== key) {
      this.microsoftCache = { key, signIn: new MicrosoftSignIn(settings, desk) };
    }
    return this.microsoftCache.signIn;
  }

  /** The organisation people sign in to (while SupportMain serves one organisation). */
  private async signInOrganisation(): Promise<string | null> {
    const { rows } = await this.pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    return rows[0]?.id ?? null;
  }

  /**
   * Checks an email and password. Unknown email, wrong password, no password set and an
   * invitation not yet accepted all give the same 'invalid' answer. A disabled account says
   * so, but only after the right password. A locked account says so too,
   * so the person knows to ask an admin to unlock it.
   */
  async signIn(email: string, password: string, meta: SessionMeta): Promise<SignInResult> {
    const invalid = { status: 'invalid' } as const;
    const organisationId = await this.signInOrganisation();
    if (!organisationId) {
      await verifyPassword(null, password);
      return invalid;
    }
    return withOrganisation(this.pool, organisationId, async (client) => {
      // FOR UPDATE: two sign-ins for the same person at once can't both miss a failed attempt.
      const { rows } = await client.query<{
        id: string;
        email: string;
        display_name: string;
        password_hash: string | null;
        status: string;
        totp_enabled: boolean;
      }>(
        `SELECT id, email, display_name, password_hash, status,
                totp_enabled_at IS NOT NULL AS totp_enabled
         FROM users WHERE email = $1 FOR UPDATE`,
        [email.trim()],
      );
      const user = rows[0];
      // Always check the password, even for an unknown account, so the response time
      // doesn't reveal which email addresses exist.
      const ok = await verifyPassword(user?.password_hash, password);
      const audit = (action: AuditAction, details: Record<string, unknown> = {}) =>
        recordAudit(client, organisationId, {
          action,
          actorUserId: user?.id ?? null,
          targetType: user ? 'user' : undefined,
          targetId: user?.id ?? null,
          details: { method: 'password', ...details },
          meta,
        });
      if (!user) {
        await audit('sign_in.failed', { email: email.trim(), reason: 'unknown_email' });
        return invalid;
      }
      const minutesLeft = await lockMinutesLeft(client, user.id, meta.ipAddress);
      if (minutesLeft !== null) {
        await audit('sign_in.locked');
        return { status: 'locked', minutesLeft };
      }
      if (!ok) {
        // Count the wrong password; at the limit, lock the account and start counting again.
        const locked = await recordFailedAttempt(
          client,
          user.id,
          this.config.lockout,
          meta.ipAddress,
        );
        await audit('sign_in.failed', {
          reason: user.password_hash ? 'wrong_password' : 'no_password',
          ...(locked ? { lockedNow: true } : {}),
        });
        // Commit the count even though the answer is a refusal.
        return locked
          ? { status: 'locked', minutesLeft: this.config.lockout.lockoutMinutes }
          : invalid;
      }
      if (user.status === 'disabled' || user.status === 'locked') {
        await audit('sign_in.disabled');
        return { status: 'disabled' };
      }
      if (user.status !== 'active') {
        await audit('sign_in.failed', { reason: 'invitation_not_accepted' });
        return invalid;
      }
      // With an authenticator set up, the count of wrong tries is only cleared once the code is
      // right too; otherwise typing the password again would give endless guesses at the code.
      if (!user.totp_enabled) await clearFailedAttempts(client, user.id, meta.ipAddress);
      await audit('sign_in.succeeded');
      const cookie = await createSession(
        client,
        organisationId,
        user.id,
        this.config.session,
        meta,
      );
      return {
        status: 'ok',
        cookie,
        user: { id: user.id, email: user.email, displayName: user.display_name },
        // A password is never enough on its own: an authenticator code is always next.
        mfa: user.totp_enabled ? 'code' : 'setup',
      };
    });
  }

  /**
   * Signs in someone Microsoft has vouched for, by matching their email address to an
   * active or invited SupportMain user (which accepts the invitation). Returns null when
   * there is no such user, and 'disabled' for a disabled account. A password lockout
   * doesn't apply: Microsoft checked who they are. SupportMain MFA doesn't apply either:
   * Microsoft accounts get MFA from Microsoft, so the session
   * counts as MFA-verified straight away. Only local password accounts need a SupportMain code.
   */
  async signInWithMicrosoft(
    email: string,
    meta: SessionMeta,
  ): Promise<{ cookie: string } | 'disabled' | null> {
    const organisationId = await this.signInOrganisation();
    if (!organisationId) return null;
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM users WHERE email = $1',
        [email],
      );
      const user = rows[0];
      const audit = (action: AuditAction, details: Record<string, unknown> = {}) =>
        recordAudit(client, organisationId, {
          action,
          actorUserId: user?.id ?? null,
          targetType: user ? 'user' : undefined,
          targetId: user?.id ?? null,
          details: { method: 'microsoft', ...details },
          meta,
        });
      if (!user) {
        await audit('sign_in.failed', { email, reason: 'no_account' });
        return null;
      }
      if (user.status === 'disabled' || user.status === 'locked') {
        await audit('sign_in.disabled');
        return 'disabled';
      }
      if (user.status !== 'active' && user.status !== 'invited') {
        await audit('sign_in.failed', { reason: 'deleted' });
        return null;
      }
      if (user.status === 'invited') await audit('invitation.accepted');
      await audit('sign_in.succeeded');
      // Signing in with Microsoft accepts an invitation.
      await client.query(
        "UPDATE users SET status = 'active' WHERE id = $1 AND status = 'invited'",
        [user.id],
      );
      const cookie = await createSession(
        client,
        organisationId,
        user.id,
        this.config.session,
        meta,
        'microsoft',
        true,
      );
      return { cookie };
    });
  }

  /**
   * Records that the signed-in person just confirmed themselves again with Microsoft. Only
   * counts when Microsoft vouched for the very person this session belongs to.
   */
  async markReauthenticated(session: ActiveSession, email: string): Promise<boolean> {
    if (session.viewingAs) return false;
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rows } = await client.query<{ email: string }>(
        'SELECT email FROM users WHERE id = $1',
        [session.realUserId],
      );
      if (rows[0]?.email.toLowerCase() !== email.toLowerCase()) return false;
      await client.query('UPDATE sessions SET reauth_at = now() WHERE id = $1', [
        session.sessionId,
      ]);
      return true;
    });
  }

  /**
   * Queues a password reset email if the address belongs to an active user. Says nothing
   * about whether it did, so the answer can't be used to find out who has an account.
   */
  async requestPasswordReset(email: string): Promise<void> {
    const organisationId = await this.signInOrganisation();
    if (!organisationId) return;
    const userId = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        "SELECT id FROM users WHERE email = $1 AND status = 'active'",
        [email.trim()],
      );
      const id = rows[0]?.id;
      if (id) {
        await recordAudit(client, organisationId, {
          action: 'password.reset_requested',
          targetType: 'user',
          targetId: id,
        });
      }
      return id;
    });
    if (!userId) return;
    await sendOrganisationJobOnce(
      this.boss,
      QUEUES.passwordResetEmail,
      organisationId,
      { userId },
      `password-reset:${userId}`,
      RESET_COOLDOWN_SECONDS,
    );
  }

  async isResetLinkUsable(link: string): Promise<boolean> {
    return isResetLinkUsable(this.pool, link);
  }

  async completePasswordReset(link: string, password: string): Promise<CompleteResetResult> {
    return completePasswordReset(this.pool, link, password);
  }

  async session(cookie: string | undefined, touch = true): Promise<ActiveSession | null> {
    return findSession(this.pool, cookie, this.config.session, touch);
  }

  /** The signed-in person, and what (if anything) is still needed for MFA. */
  async currentUser(session: ActiveSession): Promise<MeResponse | null> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        email: string;
        display_name: string;
        totp_enabled: boolean;
      }>(
        `SELECT id, email, display_name, totp_enabled_at IS NOT NULL AS totp_enabled
         FROM users WHERE id = ANY($1::uuid[])`,
        [[session.userId, session.realUserId]],
      );
      const toUser = (id: string): AuthUser | null => {
        const row = rows.find((r) => r.id === id);
        return row ? { id: row.id, email: row.email, displayName: row.display_name } : null;
      };
      const user = toUser(session.userId);
      const row = rows.find((r) => r.id === session.userId);
      if (!user || !row) return null;
      const mfa: MfaState = session.mfaVerified ? 'verified' : row.totp_enabled ? 'code' : 'setup';
      const realUser = session.viewingAs ? toUser(session.realUserId) : null;
      const idleMinutes = await idleMinutesFor(client, session.realUserId, this.config.session);
      return realUser
        ? { user, mfa, idleMinutes, viewingAs: { realUser } }
        : { user, mfa, idleMinutes };
    });
  }

  /** Why a dead session cookie stopped working: a disabled account, or a timeout. */
  endedSession(cookie: string | undefined): Promise<EndedSession> {
    return endedSession(this.pool, cookie, this.config.session);
  }

  /** Seconds until the session times out, without counting the check as activity. */
  idleSecondsLeft(cookie: string | undefined): Promise<number | null> {
    return idleSecondsLeft(this.pool, cookie, this.config.session);
  }

  async signOut(cookie: string | undefined, meta: SessionMeta = {}): Promise<void> {
    const session = await this.session(cookie);
    await revokeSession(this.pool, cookie);
    if (session) {
      await withOrganisation(this.pool, session.organisationId, (client) =>
        recordAudit(client, session.organisationId, {
          action: 'sign_out',
          actorUserId: session.realUserId,
          targetType: 'session',
          targetId: session.sessionId,
          details: { reason: 'manual' },
          meta,
        }),
      );
    }
  }
}
