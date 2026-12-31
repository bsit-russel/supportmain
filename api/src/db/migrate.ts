import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, Pool } from 'pg';
import { installJobQueue } from '../jobs/queue';

/** Folder with the versioned SQL migrations (api/drizzle). */
export const MIGRATIONS_FOLDER = join(__dirname, '..', '..', 'drizzle');

/** The database user the running API and workers connect as (it cannot bypass row-level security). */
export const APP_ROLE = 'supportmain_app';

/**
 * Applies every migration that has not been applied yet, in order, as the database owner.
 * When appPassword is given, the app user is also allowed to log in with that password.
 */
export async function runMigrations(adminUrl: string, appPassword?: string): Promise<void> {
  const pool = new Pool({ connectionString: adminUrl });
  try {
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
  // The background job queue's own tables (pg-boss), in the pgboss schema.
  await installJobQueue(adminUrl, APP_ROLE);
  if (appPassword) {
    const client = new Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await allowLogin(client, appPassword);
    } finally {
      await client.end();
    }
  }
}

/**
 * A role belongs to the whole database server, so two migrations running at once can change it at
 * the same moment, and Postgres refuses one of them. That one tries again.
 */
export async function allowLogin(client: Client, appPassword: string): Promise<void> {
  const sql = `ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD ${client.escapeLiteral(appPassword)}`;
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(sql);
      return;
    } catch (error) {
      const clash = error instanceof Error && error.message === 'tuple concurrently updated';
      if (!clash || attempt === 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * attempt * 50));
    }
  }
}

// Run directly (node dist/db/migrate.js): this is the one-off step Docker Compose runs
// before the API starts.
if (require.main === module) {
  const url = process.env.DATABASE_ADMIN_URL;
  const appPassword = process.env.APP_DB_PASSWORD;
  if (!url || !appPassword) {
    console.error(
      'Cannot migrate the database: DATABASE_ADMIN_URL and APP_DB_PASSWORD must be set.',
    );
    process.exit(1);
  }
  runMigrations(url, appPassword)
    .then(() => console.log('Database migrations are up to date.'))
    .catch((error: unknown) => {
      console.error('Database migration failed:', error);
      process.exit(1);
    });
}
