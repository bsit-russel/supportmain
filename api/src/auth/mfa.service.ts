import type { AuditAction } from '@supportmain/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { recordAudit } from '../audit/audit';
import { withOrganisation } from '../db/tenant';
import { clearFailedAttempts, lockMinutesLeft, recordFailedAttempt } from './lockout';
import {
  checkTotp,
  decryptSecret,
  encryptSecret,
  looksLikeRecoveryCode,
  newTotpSecret,
  replaceRecoveryCodes,
  useRecoveryCode,
} from './mfa';
import type { ActiveSession } from './sessions';

export type MfaResult<T = object> =
  | ({ status: 'ok' } & T)
  | { status: 'wrong_code' }
  | { status: 'locked'; minutesLeft: number }
  | { status: 'not_allowed'; message: string };

interface MfaUser {
  email: string;
  totp_secret: string | null;
  totp_enabled: boolean;
  totp_last_step: string | null;
  minutes_left: number | null;
}

@Injectable()
export class MfaService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private async loadUser(
    client: PoolClient,
    session: ActiveSession,
    ip: string | undefined,
  ): Promise<MfaUser> {
    const { rows } = await client.query<MfaUser>(
      `SELECT email, totp_secret, totp_enabled_at IS NOT NULL AS totp_enabled, totp_last_step
       FROM users WHERE id = $1 FOR UPDATE`,
      [session.userId],
    );
    if (!rows[0]) throw new Error('User not found');
    const minutes = await lockMinutesLeft(client, session.userId, ip);
    return { ...rows[0], minutes_left: minutes };
  }

  private async markVerified(client: PoolClient, sessionId: string): Promise<void> {
    await client.query('UPDATE sessions SET mfa_verified_at = now() WHERE id = $1', [sessionId]);
  }

  private async wrongCode(
    client: PoolClient,
    session: ActiveSession,
    ip: string | undefined,
  ): Promise<MfaResult<never>> {
    const locked = await recordFailedAttempt(client, session.userId, this.config.lockout, ip);
    await this.audit(client, session, 'mfa.failed', locked ? { lockedNow: true } : {});
    return locked
      ? { status: 'locked', minutesLeft: this.config.lockout.lockoutMinutes }
      : { status: 'wrong_code' };
  }

  private audit(
    client: PoolClient,
    session: ActiveSession,
    action: AuditAction,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return recordAudit(client, session.organisationId, {
      action,
      actorUserId: session.userId,
      targetType: 'user',
      targetId: session.userId,
      details,
    });
  }

  /**
   * Starts setting up an authenticator app: makes a new secret and returns what to show as
   * a QR code. Only for someone who has no confirmed authenticator yet.
   */
  async startSetup(session: ActiveSession): Promise<MfaResult<{ uri: string; secret: string }>> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const user = await this.loadUser(client, session, undefined);
      if (user.totp_enabled) {
        return {
          status: 'not_allowed',
          message: 'An authenticator app is already set up for this account.',
        };
      }
      const organisation = await client.query<{ name: string }>('SELECT name FROM organisations');
      const { secret, uri } = newTotpSecret(user.email, organisation.rows[0]?.name);
      await client.query('UPDATE users SET totp_secret = $1 WHERE id = $2', [
        encryptSecret(secret, this.config.mfaEncryptionKey),
        session.userId,
      ]);
      return { status: 'ok', uri, secret };
    });
  }

  /**
   * Finishes setup with the first code from the app. Turns MFA on, completes this sign-in,
   * and returns new recovery codes to show once.
   */
  async confirmSetup(
    session: ActiveSession,
    code: string,
    ip?: string,
  ): Promise<MfaResult<{ recoveryCodes: string[] }>> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const user = await this.loadUser(client, session, ip);
      if (user.totp_enabled || !user.totp_secret) {
        return { status: 'not_allowed', message: 'Start setting up the authenticator app first.' };
      }
      if (user.minutes_left !== null) return { status: 'locked', minutesLeft: user.minutes_left };
      const secret = decryptSecret(user.totp_secret, this.config.mfaEncryptionKey);
      const step = checkTotp(secret, user.email, code, null);
      if (step === null) return this.wrongCode(client, session, ip);
      await client.query(
        'UPDATE users SET totp_enabled_at = now(), totp_last_step = $1 WHERE id = $2',
        [step, session.userId],
      );
      await clearFailedAttempts(client, session.userId, ip);
      const recoveryCodes = await replaceRecoveryCodes(
        client,
        session.organisationId,
        session.userId,
      );
      await this.markVerified(client, session.sessionId);
      await this.audit(client, session, 'mfa.set_up');
      return { status: 'ok', recoveryCodes };
    });
  }

  /**
   * Completes a sign-in with a code from the authenticator app or a recovery code. Wrong
   * codes count towards the same lockout as wrong passwords.
   */
  async verify(
    session: ActiveSession,
    code: string,
    ip?: string,
  ): Promise<MfaResult<{ usedRecoveryCode: boolean }>> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const user = await this.loadUser(client, session, ip);
      if (!user.totp_enabled || !user.totp_secret) {
        return { status: 'not_allowed', message: 'Set up an authenticator app first.' };
      }
      if (user.minutes_left !== null) return { status: 'locked', minutesLeft: user.minutes_left };

      let usedRecoveryCode = false;
      if (looksLikeRecoveryCode(code)) {
        usedRecoveryCode = await useRecoveryCode(client, session.userId, code);
        if (!usedRecoveryCode) return this.wrongCode(client, session, ip);
      } else {
        const secret = decryptSecret(user.totp_secret, this.config.mfaEncryptionKey);
        const lastStep = user.totp_last_step === null ? null : Number(user.totp_last_step);
        const step = checkTotp(secret, user.email, code, lastStep);
        if (step === null) return this.wrongCode(client, session, ip);
        await client.query('UPDATE users SET totp_last_step = $1 WHERE id = $2', [
          step,
          session.userId,
        ]);
      }
      await clearFailedAttempts(client, session.userId, ip);
      await this.markVerified(client, session.sessionId);
      await this.audit(
        client,
        session,
        usedRecoveryCode ? 'mfa.recovery_code_used' : 'mfa.verified',
      );
      return { status: 'ok', usedRecoveryCode };
    });
  }

  /** Replaces the recovery codes (for someone already fully signed in). */
  async newRecoveryCodes(session: ActiveSession): Promise<string[]> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const codes = await replaceRecoveryCodes(client, session.organisationId, session.userId);
      await this.audit(client, session, 'mfa.recovery_codes_replaced');
      return codes;
    });
  }

  /** How many unused recovery codes are left. */
  async recoveryCodesLeft(session: ActiveSession): Promise<number> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL',
        [session.userId],
      );
      return rows[0]?.n ?? 0;
    });
  }
}

/**
 * Turns MFA off for a person who lost their phone and recovery codes, so they set it up
 * again at their next sign-in. Also signs them out everywhere. Used by an admin.
 */
export async function resetMfa(
  client: PoolClient,
  userId: string,
  actorUserId: string | null = null,
): Promise<void> {
  await client.query(
    'UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = $1',
    [userId],
  );
  await client.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
  await client.query(
    'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
  await client.query(
    `UPDATE desktop_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );
  await client.query('DELETE FROM desktop_pair_codes WHERE user_id = $1', [userId]);
  const { rows } = await client.query<{ organisation_id: string }>(
    'SELECT organisation_id FROM users WHERE id = $1',
    [userId],
  );
  if (rows[0]) {
    await recordAudit(client, rows[0].organisation_id, {
      action: 'mfa.reset',
      actorUserId,
      targetType: 'user',
      targetId: userId,
      details: actorUserId ? {} : { via: 'command line' },
    });
  }
}
