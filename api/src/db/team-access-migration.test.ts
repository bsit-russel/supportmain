import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from './migrate';
import { dropDatabase, withMigrationLock } from './test-helpers';

const adminUrl = process.env.TEST_DATABASE_URL;
const dbName = `team_access_migration_${process.pid}`;

/** Migration 0101 turns project work marks into switches without changing anyone's access. */
describe.skipIf(!adminUrl)('the team access migration', () => {
  let admin: Pool;
  let pool: Pool;
  const folder = mkdtempSync(join(tmpdir(), 'migrations-'));

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl as string);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
  });

  afterAll(async () => {
    await pool.end();
    await dropDatabase(admin, dbName);
    await admin.end();
    rmSync(folder, { recursive: true, force: true });
  });

  it('switches marked groups on, leaves the others alone and splits the Project work row', async () => {
    // Everything up to and including 0100 first.
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    const journalFile = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((e) => e.idx <= 100);
    writeFileSync(journalFile, JSON.stringify(journal));
    await withMigrationLock(admin, () => migrate(drizzle(pool), { migrationsFolder: folder }));

    const org = (
      await pool.query(
        "INSERT INTO organisations (name, slug) VALUES ('Old install', 'old-install') RETURNING id",
      )
    ).rows[0].id as string;
    await pool.query(
      `INSERT INTO tree_nodes (organisation_id, kind, name, project_work)
       VALUES ($1, 'team', 'Network', true), ($1, 'team', 'Desk', false)`,
      [org],
    );
    // A team below a marked department follows it, without a mark of its own.
    await pool.query(
      `INSERT INTO tree_nodes (organisation_id, kind, name, parent_id)
       SELECT $1, 'team', 'Network below', id FROM tree_nodes WHERE name = 'Network'`,
      [org],
    );
    await pool.query(
      `INSERT INTO visibility_rules (organisation_id, grp, kind, can_see, can_open, can_edit)
       VALUES ($1, 'project_work', 'service', true, false, false),
              ($1, 'project_work', 'project', true, true, false)`,
      [org],
    );

    await withMigrationLock(admin, () =>
      migrate(drizzle(pool), { migrationsFolder: MIGRATIONS_FOLDER }),
    );
    const nodes = await pool.query(
      'SELECT name, works_service AS s, works_projects AS p FROM tree_nodes ORDER BY name',
    );
    expect(nodes.rows).toEqual([
      { name: 'Desk', s: null, p: null },
      { name: 'Network', s: true, p: true },
      { name: 'Network below', s: null, p: null },
    ]);
    const rules = await pool.query(
      'SELECT grp, kind, can_open AS open FROM visibility_rules ORDER BY grp',
    );
    expect(rules.rows).toEqual([
      { grp: 'project_work', kind: 'project', open: true },
      { grp: 'service_work', kind: 'service', open: false },
    ]);
  });
});
