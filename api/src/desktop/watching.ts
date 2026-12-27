import type { PoolClient } from 'pg';
import { DEVICE_WATCHING_MS } from '../presence/presence';

/**
 * Whether a desktop app will show this person their news: checked in just now, from a computer
 * that is in use. An app on a locked or idle computer doesn't count, so other alerts still go.
 */
export async function desktopAppWatching(client: PoolClient, userId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM desktop_devices
     WHERE user_id = $1 AND revoked_at IS NULL AND NOT idle
       AND last_seen_at > now() - make_interval(secs => $2)
     LIMIT 1`,
    [userId, DEVICE_WATCHING_MS / 1000],
  );
  return !!rowCount;
}
