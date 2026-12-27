import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from './test-helpers';

describe.skipIf(!testDatabaseUrl)('core tables', () => {
  let db: TestDatabase;
  let orgA: string;
  let orgB: string;
  let userA: string;
  let userB: string;
  let nodeA: string;
  let nodeB: string;

  async function one(sql: string, params: unknown[]): Promise<string> {
    const result = await db.pool.query(sql, params);
    return result.rows[0].id as string;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    orgA = await one("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id", []);
    orgB = await one("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id", []);
    const user =
      "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, $2, 'U') RETURNING id";
    userA = await one(user, [orgA, 'Pat@Example.com']);
    userB = await one(user, [orgB, 'pat@example.com']);
    const node =
      "INSERT INTO tree_nodes (organisation_id, parent_id, kind, name) VALUES ($1, $2, $3, 'N') RETURNING id";
    nodeA = await one(node, [orgA, null, 'department']);
    nodeB = await one(node, [orgB, null, 'department']);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('allows the same email in different organisations but not twice in one', async () => {
    await expect(
      db.pool.query(
        "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, 'PAT@example.com', 'X')",
        [orgA],
      ),
    ).rejects.toThrow(/users_org_email_unique/);
  });

  it('builds a tree of any depth inside one organisation', async () => {
    const team = await one(
      "INSERT INTO tree_nodes (organisation_id, parent_id, kind, name) VALUES ($1, $2, 'team', 'T') RETURNING id",
      [orgA, nodeA],
    );
    const sub = await one(
      "INSERT INTO tree_nodes (organisation_id, parent_id, kind, name) VALUES ($1, $2, 'team', 'S') RETURNING id",
      [orgA, team],
    );
    expect(sub).toBeTruthy();
  });

  it('refuses a parent from another organisation', async () => {
    await expect(
      db.pool.query(
        "INSERT INTO tree_nodes (organisation_id, parent_id, kind, name) VALUES ($1, $2, 'team', 'X')",
        [orgA, nodeB],
      ),
    ).rejects.toThrow(/tree_nodes_parent_fk/);
  });

  it('refuses a membership that crosses organisations', async () => {
    await db.pool.query(
      'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
      [orgA, userA, nodeA],
    );
    await expect(
      db.pool.query(
        'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
        [orgA, userB, nodeA],
      ),
    ).rejects.toThrow(/memberships_user_fk/);
    await expect(
      db.pool.query(
        'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
        [orgA, userA, nodeB],
      ),
    ).rejects.toThrow(/memberships_node_fk/);
  });

  it('keeps super admin grants organisation-wide and other roles on a node', async () => {
    const grant =
      'INSERT INTO role_grants (organisation_id, user_id, node_id, role) VALUES ($1, $2, $3, $4)';
    await db.pool.query(grant, [orgA, userA, null, 'global_admin']);
    await db.pool.query(grant, [orgA, userA, nodeA, 'lead']);
    await expect(db.pool.query(grant, [orgA, userA, nodeA, 'global_admin'])).rejects.toThrow(
      /role_grants_node_matches_role/,
    );
    await expect(db.pool.query(grant, [orgA, userA, null, 'lead'])).rejects.toThrow(
      /role_grants_node_matches_role/,
    );
    await expect(db.pool.query(grant, [orgA, userA, null, 'global_admin'])).rejects.toThrow(
      /role_grants_unique/,
    );
    await expect(db.pool.query(grant, [orgA, userA, nodeB, 'lead'])).rejects.toThrow(
      /role_grants_node_fk/,
    );
  });
});
