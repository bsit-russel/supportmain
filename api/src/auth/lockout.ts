import type { PoolClient } from 'pg';
import { addressKey } from '../security/rate-limit';

export interface LockoutSettings {
  maxAttempts: number;
  lockoutMinutes: number;
}

/**
 * How many times the per-address limit the whole account takes, so someone who only knows the
 * email address can't keep its owner out from one address.
 */
export const ACCOUNT_LIMIT_FACTOR = 6;

/**
 * Counts a wrong password or wrong authenticator code, against the address it came from and
 * against the account. At the limit that address is locked out of the account for a while; at
 * ACCOUNT_LIMIT_FACTOR times the limit, from however many addresses, the account is. The
 * count that reached its limit starts again. Returns true when this attempt locked either.
 */
export async function recordFailedAttempt(
  client: PoolClient,
  userId: string,
  settings: LockoutSettings,
  ip: string | undefined,
): Promise<boolean> {
  const address = await client.query<{ locked: boolean }>(
    `INSERT INTO sign_in_failures AS f (organisation_id, user_id, address, failures, locked_until)
     SELECT organisation_id, id, $2, CASE WHEN $3 <= 1 THEN 0 ELSE 1 END,
            CASE WHEN $3 <= 1 THEN now() + make_interval(mins => $4) END
     FROM users WHERE id = $1
     ON CONFLICT (organisation_id, user_id, address) DO UPDATE SET
       failures = CASE WHEN f.failures + 1 >= $3 THEN 0 ELSE f.failures + 1 END,
       locked_until = CASE WHEN f.failures + 1 >= $3
                           THEN now() + make_interval(mins => $4) ELSE f.locked_until END,
       updated_at = now()
     RETURNING coalesce(locked_until > now(), false) AS locked`,
    [userId, addressKey(ip ?? ''), settings.maxAttempts, settings.lockoutMinutes],
  );
  const account = await client.query<{ locked: boolean }>(
    `UPDATE users SET
       failed_sign_ins = CASE WHEN failed_sign_ins + 1 >= $2 THEN 0 ELSE failed_sign_ins + 1 END,
       locked_until = CASE WHEN failed_sign_ins + 1 >= $2
                           THEN now() + make_interval(mins => $3) ELSE locked_until END
     WHERE id = $1
     RETURNING coalesce(locked_until > now(), false) AS locked`,
    [userId, settings.maxAttempts * ACCOUNT_LIMIT_FACTOR, settings.lockoutMinutes],
  );
  // Old rows of this person's are of no further use.
  await client.query(
    `DELETE FROM sign_in_failures WHERE user_id = $1
       AND updated_at < now() - interval '1 day' AND coalesce(locked_until <= now(), true)`,
    [userId],
  );
  return (address.rows[0]?.locked ?? false) || (account.rows[0]?.locked ?? false);
}

/** After the right password or code: the account's count and this address's are cleared. */
export async function clearFailedAttempts(
  client: PoolClient,
  userId: string,
  ip: string | undefined,
): Promise<void> {
  await client.query('UPDATE users SET failed_sign_ins = 0, locked_until = NULL WHERE id = $1', [
    userId,
  ]);
  await client.query('DELETE FROM sign_in_failures WHERE user_id = $1 AND address = $2', [
    userId,
    addressKey(ip ?? ''),
  ]);
}

/** After an admin's action or a new password: every address may try again. */
export async function clearAllFailures(client: PoolClient, userId: string): Promise<void> {
  await client.query('DELETE FROM sign_in_failures WHERE user_id = $1', [userId]);
}

/** Minutes left on a lock of the account or of this address, or null when neither is locked. */
export async function lockMinutesLeft(
  client: PoolClient,
  userId: string,
  ip: string | undefined,
): Promise<number | null> {
  const { rows } = await client.query<{ minutes: number | null }>(
    `SELECT ceil(extract(epoch FROM max(until) - now()) / 60)::int AS minutes
     FROM (SELECT locked_until AS until FROM users WHERE id = $1
           UNION ALL
           SELECT locked_until FROM sign_in_failures WHERE user_id = $1 AND address = $2) l
     WHERE until > now()`,
    [userId, addressKey(ip ?? '')],
  );
  return rows[0]?.minutes ?? null;
}
