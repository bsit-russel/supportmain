import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_ORGANISATION_ID, seedDemo } from './seed';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from './test-helpers';
import { withOrganisation } from './tenant';

describe.skipIf(!testDatabaseUrl)('demo seed', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db.drop();
  });

  async function counts(): Promise<Record<string, number>> {
    const { rows } = await db.pool.query(`
      SELECT (SELECT count(*) FROM organisations)::int AS organisations,
             (SELECT count(*) FROM tree_nodes)::int AS nodes,
             (SELECT count(*) FROM users)::int AS users,
             (SELECT count(*) FROM memberships)::int AS memberships,
             (SELECT count(*) FROM role_grants)::int AS grants`);
    return rows[0];
  }

  it('creates the demo organisation as the app user, through row-level security', async () => {
    const result = await seedDemo(db.appPool);
    expect(result.created).toBe(true);
    expect(await counts()).toEqual({
      organisations: 1,
      nodes: 5,
      users: 8,
      memberships: 2,
      grants: 6,
    });
  });

  it('builds a tree with teams under departments and one super admin', async () => {
    const { rows: teams } = await db.pool.query(`
      SELECT t.name FROM tree_nodes t JOIN tree_nodes d ON d.id = t.parent_id
      WHERE t.kind = 'team' AND d.name = 'Support' ORDER BY t.name`);
    expect(teams.map((r) => r.name)).toEqual(['Field Services', 'Service Desk']);
    const { rows: admins } = await db.pool.query(`
      SELECT u.email FROM role_grants g JOIN users u ON u.id = g.user_id
      WHERE g.role = 'global_admin'`);
    expect(admins.map((r) => r.email)).toEqual(['admin@example.com']);
  });

  it('starts with the default ticket types, in order', async () => {
    const { rows } = await db.pool.query('SELECT name FROM ticket_types ORDER BY position');
    expect(rows.map((r) => r.name)).toEqual(['Question', 'Service request', 'Fault', 'Project']);
  });

  it('changes nothing when run again', async () => {
    const before = await counts();
    const result = await seedDemo(db.appPool);
    expect(result.created).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it('keeps the demo data hidden from another organisation', async () => {
    const other = '11111111-1111-4111-8111-111111111111';
    await db.pool.query(
      "INSERT INTO organisations (id, name, slug) VALUES ($1, 'Other', 'other')",
      [other],
    );
    const seen = await withOrganisation(db.appPool, other, async (client) => {
      const { rows } = await client.query('SELECT count(*)::int AS n FROM users');
      return rows[0].n as number;
    });
    expect(seen).toBe(0);
    const own = await withOrganisation(db.appPool, DEMO_ORGANISATION_ID, async (client) => {
      const { rows } = await client.query('SELECT count(*)::int AS n FROM users');
      return rows[0].n as number;
    });
    expect(own).toBe(8);
  });
});
