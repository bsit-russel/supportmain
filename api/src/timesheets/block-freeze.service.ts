import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { freezeClosedMonths } from './blocks';

const EVERY_MS = 60 * 60_000;

/** Freezes block coverage for months that have closed (hourly, so a new month is caught early). */
@Injectable()
export class BlockFreezeService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('BlockFreeze');
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    setTimeout(() => void this.sweep(), 30_000).unref();
    this.timer = setInterval(() => void this.sweep(), EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async sweep(): Promise<number> {
    let frozen = 0;
    const { rows } = await this.pool.query<{ id: string }>('SELECT app_organisation_ids() AS id');
    for (const org of rows) {
      try {
        frozen += await withOrganisation(this.pool, org.id, (c) => freezeClosedMonths(c, org.id));
      } catch (error) {
        this.log.warn(`Freezing closed months failed for one organisation: ${String(error)}`);
      }
    }
    return frozen;
  }
}
