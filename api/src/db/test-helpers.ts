import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { APP_ROLE, runMigrations } from './migrate';

/** Set when a real PostgreSQL is available for tests (see scripts/test-db.sh). */
export const testDatabaseUrl = process.env.TEST_DATABASE_URL;

export interface TestDatabase {
  /** Connected as the database owner (bypasses row-level security: for setting up data only). */
  pool: Pool;
  /** Connected as the app user, exactly as the running API connects (row-level security applies). */
  appPool: Pool;
  /** Connection string for the app user. */
  appUrl: string;
  drop(): Promise<void>;
}

/**
 * Test files run in parallel. The app user is shared by every database on the server, so
 * migrations (which create it) take turns, using a lock held on the server's main database.
 */
export async function withMigrationLock<T>(admin: Pool, work: () => Promise<T>): Promise<T> {
  const lock = await admin.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(472001)');
    return await work();
  } finally {
    await lock.query('SELECT pg_advisory_unlock(472001)');
    lock.release();
  }
}

/**
 * Drops a test database. Connections that are still closing (for example the job queue's)
 * are given a few seconds to finish first, so that forcing the drop does not cut them off
 * mid-close and raise a stray error.
 */
export async function dropDatabase(admin: Pool, name: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows } = await admin.query(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1',
      [name],
    );
    if (rows[0].n === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

/** Creates a new, fully migrated database just for one test file, and drops it afterwards. */
export async function createTestDatabase(): Promise<TestDatabase> {
  if (!testDatabaseUrl) throw new Error('TEST_DATABASE_URL is not set');
  const name = `test_${randomBytes(6).toString('hex')}`;
  // The app user is shared by every test database on the server, so all use one password.
  const appPassword = 'supportmain-test';
  const admin = new Pool({ connectionString: testDatabaseUrl });
  await admin.query(`CREATE DATABASE ${name}`);

  const adminUrl = new URL(testDatabaseUrl);
  adminUrl.pathname = `/${name}`;
  await withMigrationLock(admin, () => runMigrations(adminUrl.toString(), appPassword));

  const appUrl = new URL(adminUrl);
  appUrl.username = APP_ROLE;
  appUrl.password = appPassword;

  const pool = new Pool({ connectionString: adminUrl.toString() });
  const appPool = new Pool({ connectionString: appUrl.toString() });
  // Dropping the database at the end closes connections from the server side; that is expected.
  for (const p of [pool, appPool]) p.on('error', () => undefined);
  return {
    pool,
    appPool,
    appUrl: appUrl.toString(),
    async drop() {
      await pool.end();
      await appPool.end();
      await dropDatabase(admin, name);
      await admin.end();
    },
  };
}

/**
 * Tickets need a type. Test requests that make a ticket without one get the Question type,
 * so each test only says what it is about.
 */
export async function withTicketType(
  pool: Pool,
  method: string,
  path: string,
  body: unknown,
): Promise<unknown> {
  if (method !== 'POST' || path !== '/tickets' || typeof body !== 'object' || body === null) {
    return body;
  }
  if ('typeId' in body) return body;
  const { rows } = await pool.query("SELECT id FROM ticket_types WHERE name = 'Question'");
  return { ...body, typeId: rows[0].id as string };
}
