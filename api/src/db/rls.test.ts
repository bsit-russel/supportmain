import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_ROLE } from './migrate';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from './test-helpers';
import { withOrganisation } from './tenant';

describe.skipIf(!testDatabaseUrl)('row-level security', () => {
  let db: TestDatabase;
  let orgA: string;
  let orgB: string;
  let userB: string;

  async function one(sql: string, params: unknown[]): Promise<string> {
    const result = await db.pool.query(sql, params);
    return result.rows[0].id as string;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    // Set-up as the owner (bypasses the policies); the checks below use the app user.
    orgA = await one("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id", []);
    orgB = await one("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id", []);
    const user =
      "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, $2, 'U') RETURNING id";
    await one(user, [orgA, 'a@example.com']);
    userB = await one(user, [orgB, 'b@example.com']);
    const node =
      "INSERT INTO tree_nodes (organisation_id, kind, name) VALUES ($1, 'team', 'T') RETURNING id";
    const nodeB = await one(node, [orgB]);
    await one(node, [orgA]);
    await db.pool.query(
      'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
      [orgB, userB, nodeB],
    );
    await db.pool.query(
      "INSERT INTO role_grants (organisation_id, user_id, role) VALUES ($1, $2, 'global_admin')",
      [orgB, userB],
    );
  });

  afterAll(async () => {
    await db.drop();
  });

  it('connects as a user that cannot bypass the policies', async () => {
    const { rows } = await db.appPool.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const current = await db.appPool.query('SELECT current_user');
    expect(current.rows[0].current_user).toBe(APP_ROLE);
  });

  it('shows nothing when no organisation is set', async () => {
    for (const table of ['organisations', 'users', 'tree_nodes', 'memberships', 'role_grants']) {
      const { rows } = await db.appPool.query(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows[0].n, table).toBe(0);
    }
  });

  it('lets one organisation read only its own rows, in every table', async () => {
    await withOrganisation(db.appPool, orgA, async (client) => {
      for (const [table, column] of [
        ['organisations', 'id'],
        ['users', 'organisation_id'],
        ['tree_nodes', 'organisation_id'],
        ['memberships', 'organisation_id'],
        ['role_grants', 'organisation_id'],
      ]) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS total, count(*) FILTER (WHERE ${column} = $1)::int AS own FROM ${table}`,
          [orgA],
        );
        expect(rows[0].total, table).toBe(rows[0].own);
      }
      const users = await client.query('SELECT email FROM users');
      expect(users.rows).toEqual([{ email: 'a@example.com' }]);
      // Asking for the other organisation's row by id finds nothing.
      const other = await client.query('SELECT 1 FROM users WHERE id = $1', [userB]);
      expect(other.rowCount).toBe(0);
    });
    // Organisation B still sees its own data.
    await withOrganisation(db.appPool, orgB, async (client) => {
      const grants = await client.query('SELECT 1 FROM role_grants');
      expect(grants.rowCount).toBe(1);
    });
  });

  it("refuses to write another organisation's rows", async () => {
    await withOrganisation(db.appPool, orgA, async (client) => {
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, 'x@example.com', 'X')",
          [orgB],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query("UPDATE users SET display_name = 'hacked' WHERE id = $1", [
        userB,
      ]);
      expect(update.rowCount).toBe(0);
      const del = await client.query('DELETE FROM users WHERE id = $1', [userB]);
      expect(del.rowCount).toBe(0);
    });
    const { rows } = await db.pool.query('SELECT display_name FROM users WHERE id = $1', [userB]);
    expect(rows[0].display_name).toBe('U');
  });

  it('lets the app create a new organisation by setting its id first', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    await withOrganisation(db.appPool, id, async (client) => {
      await client.query("INSERT INTO organisations (id, name, slug) VALUES ($1, 'C', 'c')", [id]);
    });
    await withOrganisation(db.appPool, id, async (client) => {
      const { rowCount } = await client.query('SELECT 1 FROM organisations');
      expect(rowCount).toBe(1);
    });
  });

  it('forgets the organisation once the transaction ends', async () => {
    await withOrganisation(db.appPool, orgA, async () => undefined);
    const { rows } = await db.appPool.query('SELECT count(*)::int AS n FROM users');
    expect(rows[0].n).toBe(0);
  });

  it('keeps idle timeouts to their own organisation', async () => {
    await db.pool.query(
      `INSERT INTO idle_timeouts (organisation_id, role, minutes)
       VALUES ($1, 'member', 10), ($2, 'member', 20), ($2, 'global_admin', 5)`,
      [orgA, orgB],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query('SELECT organisation_id, minutes FROM idle_timeouts');
      expect(rows).toEqual([{ organisation_id: orgA, minutes: 10 }]);
      // B's settings and B's people don't count here.
      const b = await client.query('SELECT session_idle_minutes($1, 30) AS m', [userB]);
      expect(b.rows[0].m).toBe(10);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO idle_timeouts (organisation_id, role, minutes) VALUES ($1, 'lead', 9)",
          [orgB],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        'UPDATE idle_timeouts SET minutes = 6 WHERE organisation_id = $1',
        [orgB],
      );
      expect(update.rowCount).toBe(0);
    });
    await withOrganisation(db.appPool, orgB, async (client) => {
      // B's person is a super admin (5) and a team member (20): the shortest applies.
      const { rows } = await client.query('SELECT session_idle_minutes($1, 30) AS m', [userB]);
      expect(rows[0].m).toBe(5);
    });
  });

  it('keeps the Visibility table to its own organisation', async () => {
    await db.pool.query(
      `INSERT INTO visibility_rules (organisation_id, grp, kind, can_see, can_open, can_edit)
       VALUES ($1, 'member', 'project', false, false, false),
              ($2, 'member', 'project', true, false, false)`,
      [orgA, orgB],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query('SELECT organisation_id, can_see FROM visibility_rules');
      expect(rows).toEqual([{ organisation_id: orgA, can_see: false }]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO visibility_rules (organisation_id, grp, kind) VALUES ($1, 'lead', 'service')`,
          [orgB],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        'UPDATE visibility_rules SET can_see = true WHERE organisation_id = $1',
        [orgB],
      );
      expect(update.rowCount).toBe(0);
    });
    // The order of the boxes is enforced by the database too.
    await expect(
      db.pool.query(
        `INSERT INTO visibility_rules (organisation_id, grp, kind, can_see, can_open, can_edit)
         VALUES ($1, 'lead', 'service', false, true, false)`,
        [orgA],
      ),
    ).rejects.toThrow(/visibility_rules_order/);
  });

  it('keeps team-to-team access to its own organisation', async () => {
    const node = async (org: string, name: string) =>
      (
        await db.pool.query<{ id: string }>(
          `INSERT INTO tree_nodes (organisation_id, kind, name) VALUES ($1, 'team', $2) RETURNING id`,
          [org, name],
        )
      ).rows[0]!.id;
    const [a1, a2] = [await node(orgA, 'Access A1'), await node(orgA, 'Access A2')];
    const [b1, b2] = [await node(orgB, 'Access B1'), await node(orgB, 'Access B2')];
    await db.pool.query(
      `INSERT INTO node_ticket_access (organisation_id, node_id, target_node_id)
       VALUES ($1, $2, $3), ($4, $5, $6)`,
      [orgA, a1, a2, orgB, b1, b2],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query('SELECT node_id FROM node_ticket_access');
      expect(rows).toEqual([{ node_id: a1 }]);
      const insert = 'INSERT INTO node_ticket_access (organisation_id, node_id, target_node_id)';
      await client.query('SAVEPOINT s');
      await expect(client.query(`${insert} VALUES ($1, $2, $3)`, [orgB, b2, b1])).rejects.toThrow(
        /row-level security/,
      );
      await client.query('ROLLBACK TO SAVEPOINT s');
      // Nor can a group be given access to another organisation's group.
      await expect(client.query(`${insert} VALUES ($1, $2, $3)`, [orgA, a1, b1])).rejects.toThrow(
        /node_ticket_access_target_fk/,
      );
      await client.query('ROLLBACK TO SAVEPOINT s');
      const gone = await client.query('DELETE FROM node_ticket_access WHERE node_id = $1', [b1]);
      expect(gone.rowCount).toBe(0);
    });
  });

  it('keeps the ability settings to their own organisation', async () => {
    await db.pool.query(
      `INSERT INTO group_abilities (organisation_id, ability, grp, allowed)
       VALUES ($1, 'mark_spam', 'member', true), ($2, 'mark_spam', 'member', false)`,
      [orgA, orgB],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query('SELECT organisation_id, allowed FROM group_abilities');
      expect(rows).toEqual([{ organisation_id: orgA, allowed: true }]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO group_abilities (organisation_id, ability, grp, allowed)
           VALUES ($1, 'mark_spam', 'lead', true)`,
          [orgB],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        'UPDATE group_abilities SET allowed = true WHERE organisation_id = $1',
        [orgB],
      );
      expect(update.rowCount).toBe(0);
    });
  });

  it('keeps customer sites and their contacts to their own organisation', async () => {
    const company = async (org: string, name: string) =>
      (
        await db.pool.query<{ id: string }>(
          'INSERT INTO companies (organisation_id, name) VALUES ($1, $2) RETURNING id',
          [org, name],
        )
      ).rows[0]!.id;
    const cA = await company(orgA, 'Sites A');
    const cB = await company(orgB, 'Sites B');
    await db.pool.query(
      `INSERT INTO company_sites (organisation_id, company_id, name, address)
       VALUES ($1, $2, 'Head office', '1 Main Road'), ($3, $4, 'Depot', '2 Side Road')`,
      [orgA, cA, orgB, cB],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query('SELECT organisation_id FROM company_sites');
      expect(rows).toEqual([{ organisation_id: orgA }]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO company_sites (organisation_id, company_id, name, address)
           VALUES ($1, $2, 'Sneaky', 'x')`,
          [orgB, cB],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const contacts = await client.query('SELECT 1 FROM site_contacts');
      expect(contacts.rowCount).toBe(0);
    });
  });

  it('keeps the webmail domain list to its own organisation', async () => {
    await db.pool.query(
      `INSERT INTO generic_domain_overrides (organisation_id, domain, listed)
       VALUES ($1, 'a.test', true), ($2, 'b.test', true)`,
      [orgA, orgB],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query('SELECT domain FROM generic_domain_overrides');
      expect(rows).toEqual([{ domain: 'a.test' }]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO generic_domain_overrides (organisation_id, domain, listed)
           VALUES ($1, 'c.test', true)`,
          [orgB],
        ),
      ).rejects.toThrow(/row-level security/);
    });
  });

  it('protects every table: row-level security on, forced, with a policy', async () => {
    const { rows } = await db.pool.query(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
             (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'`);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      expect(row.relrowsecurity, `${row.relname} has row-level security on`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} has it forced`).toBe(true);
      expect(row.policies, `${row.relname} has a policy`).toBeGreaterThanOrEqual(1);
    }
  });
});
