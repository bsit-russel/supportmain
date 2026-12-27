import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

/**
 * True while a restore is waiting or running: anything saved now would be thrown away when
 * the restored data takes over. A request older than six hours is taken as dead.
 */
export async function restoreRunning(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query<{ id: string | null }>(
    'SELECT app_default_organisation_id() AS id',
  );
  const organisation = rows[0]?.id;
  if (!organisation) return false;
  const found = await withOrganisation(pool, organisation, (client) =>
    client.query(
      `SELECT 1 FROM backup_runs WHERE kind = 'restore' AND state IN ('requested', 'running')
         AND requested_at > now() - interval '6 hours'`,
    ),
  );
  return found.rows.length > 0;
}

/** Turns changes away while a restore runs. Looking still works, so progress can be followed. */
@Injectable()
export class RestoreGuard implements CanActivate {
  private checkedAt = 0;
  private busy = false;

  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<{ method: string; path: string }>();
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true;
    if (request.path.startsWith('/backups')) return true;
    if (Date.now() - this.checkedAt > 3000) {
      this.busy = await restoreRunning(this.pool);
      this.checkedAt = Date.now();
    }
    if (!this.busy) return true;
    throw new ServiceUnavailableException(
      'SupportMain is being restored from a backup. Try again in a few minutes.',
    );
  }
}
