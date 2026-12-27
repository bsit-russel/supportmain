import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from './migrate';
import { dropDatabase, withMigrationLock } from './test-helpers';

// Needs a real PostgreSQL: set TEST_DATABASE_URL (scripts/test-db.sh starts one).
const adminUrl = process.env.TEST_DATABASE_URL;
const dbName = `migrate_test_${process.pid}`;

describe.skipIf(!adminUrl)('migrations', () => {
  let admin: Pool;
  let testUrl: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl as string);
    url.pathname = `/${dbName}`;
    testUrl = url.toString();
  });

  afterAll(async () => {
    await dropDatabase(admin, dbName);
    await admin.end();
  });

  it('applies on an empty database and can be run twice', async () => {
    await withMigrationLock(admin, async () => {
      await runMigrations(testUrl);
      await runMigrations(testUrl);
    });
    const pool = new Pool({ connectionString: testUrl });
    try {
      const ext = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'citext'");
      expect(ext.rowCount).toBe(1);
      const applied = await pool.query(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations',
      );
      expect(applied.rows[0].n).toBeGreaterThanOrEqual(1);
    } finally {
      await pool.end();
    }
  });
});
