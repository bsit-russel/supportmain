import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';

export const DB_POOL = Symbol('DB_POOL');

/**
 * The database connection pool, as the limited app user (row-level security applies).
 * Inject it with @Inject(DB_POOL) and run work through withOrganisation.
 */
@Global()
@Module({
  providers: [
    {
      provide: DB_POOL,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Pool => {
        const pool = new Pool({ connectionString: config.databaseUrl });
        // A restore ends every connection; an idle one reporting that must not stop the API.
        pool.on('error', (error) => console.error('Database connection lost:', error.message));
        // One in use is told separately; unheard, that would end the process.
        pool.on('connect', (client) => client.on('error', () => undefined));
        return pool;
      },
    },
  ],
  exports: [DB_POOL],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
