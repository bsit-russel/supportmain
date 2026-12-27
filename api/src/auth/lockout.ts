import type { PoolClient } from 'pg';

export interface LockoutSettings {
  maxAttempts: number;
  lockoutMinutes: number;
}

/**
 * Counts a wrong password or wrong authenticator code. At the limit the account is locked
 * for a while and the count starts again. Returns true when this attempt locked it.
 */
export async function recordFailedAttempt(
  client: PoolClient,
  userId: string,
  settings: LockoutSettings,
): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>(
    `UPDATE users SET
       failed_sign_ins = CASE WHEN failed_sign_ins + 1 >= $2 THEN 0 ELSE failed_sign_ins + 1 END,
       locked_until = CASE WHEN failed_sign_ins + 1 >= $2
                           THEN now() + make_interval(mins => $3) ELSE locked_until END
     WHERE id = $1
     RETURNING coalesce(locked_until > now(), false) AS locked`,
    [userId, settings.maxAttempts, settings.lockoutMinutes],
  );
  return rows[0]?.locked ?? false;
}

export async function clearFailedAttempts(client: PoolClient, userId: string): Promise<void> {
  await client.query('UPDATE users SET failed_sign_ins = 0, locked_until = NULL WHERE id = $1', [
    userId,
  ]);
}

/** Minutes left on a lock, or null when the account is not locked. */
export const MINUTES_LEFT_SQL = `CASE WHEN locked_until > now()
  THEN ceil(extract(epoch FROM locked_until - now()) / 60)::int END`;
