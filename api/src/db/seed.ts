import { Pool, type PoolClient } from 'pg';
import { withOrganisation } from './tenant';
import { addDefaultTicketTypes } from '../tickets/defaults';

/**
 * Demo data for development and demonstrations: one organisation with a small management
 * tree, people and roles. It runs as the limited app user, through row-level security,
 * exactly like the app. Running it again changes nothing.
 *
 * The people have no passwords (sign-in is built later) and use example.com addresses,
 * which can never receive mail.
 */

/** Fixed ID, so the seed can tell whether the demo organisation already exists. */
export const DEMO_ORGANISATION_ID = '00000000-0000-4000-8000-00000000de00';

type Role = 'global_admin' | 'lead' | 'team_lead' | 'coordinator';

interface DemoNode {
  key: string;
  kind: 'department' | 'team';
  name: string;
  parent?: string;
}

interface DemoUser {
  email: string;
  name: string;
  /** Node keys the person is a member of. */
  memberOf: string[];
  roles: { role: Role; node?: string }[];
}

const NODES: DemoNode[] = [
  { key: 'support', kind: 'department', name: 'Support' },
  { key: 'service-desk', kind: 'team', name: 'Service Desk', parent: 'support' },
  { key: 'field', kind: 'team', name: 'Field Services', parent: 'support' },
  { key: 'projects', kind: 'department', name: 'Projects' },
  { key: 'onboarding', kind: 'team', name: 'Onboarding', parent: 'projects' },
];

const USERS: DemoUser[] = [
  {
    email: 'admin@example.com',
    name: 'Ada Admin',
    memberOf: [],
    roles: [{ role: 'global_admin' }],
  },
  {
    email: 'lerato@example.com',
    name: 'Lerato Mokoena',
    memberOf: [],
    roles: [{ role: 'lead', node: 'support' }],
  },
  {
    email: 'sipho@example.com',
    name: 'Sipho Dlamini',
    memberOf: [],
    roles: [{ role: 'coordinator', node: 'service-desk' }],
  },
  {
    email: 'anika@example.com',
    name: 'Anika van der Merwe',
    memberOf: ['service-desk'],
    roles: [],
  },
  {
    email: 'thabo@example.com',
    name: 'Thabo Nkosi',
    memberOf: [],
    roles: [{ role: 'team_lead', node: 'service-desk' }],
  },
  {
    email: 'priya@example.com',
    name: 'Priya Naidoo',
    memberOf: [],
    roles: [{ role: 'lead', node: 'field' }],
  },
  { email: 'johan@example.com', name: 'Johan Botha', memberOf: ['field'], roles: [] },
  {
    email: 'zanele@example.com',
    name: 'Zanele Khumalo',
    memberOf: [],
    roles: [{ role: 'lead', node: 'projects' }],
  },
];

export interface SeedResult {
  created: boolean;
  organisationId: string;
}

async function insertId(client: PoolClient, sql: string, params: unknown[]): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  return rows[0]!.id;
}

/** Creates the demo organisation, unless it already exists. */
export async function seedDemo(pool: Pool): Promise<SeedResult> {
  const org = DEMO_ORGANISATION_ID;
  return withOrganisation(pool, org, async (client) => {
    const existing = await client.query('SELECT 1 FROM organisations WHERE id = $1', [org]);
    if (existing.rowCount) return { created: false, organisationId: org };

    await client.query(
      "INSERT INTO organisations (id, name, slug, time_zone) VALUES ($1, 'Demo Organisation', 'demo', 'Africa/Johannesburg')",
      [org],
    );
    await addDefaultTicketTypes(client, org);

    const nodeIds = new Map<string, string>();
    for (const node of NODES) {
      const parentId = node.parent ? nodeIds.get(node.parent) : null;
      nodeIds.set(
        node.key,
        await insertId(
          client,
          'INSERT INTO tree_nodes (organisation_id, parent_id, kind, name) VALUES ($1, $2, $3, $4) RETURNING id',
          [org, parentId, node.kind, node.name],
        ),
      );
    }

    for (const user of USERS) {
      const userId = await insertId(
        client,
        "INSERT INTO users (organisation_id, email, display_name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
        [org, user.email, user.name],
      );
      for (const key of user.memberOf) {
        await client.query(
          'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
          [org, userId, nodeIds.get(key)],
        );
      }
      for (const grant of user.roles) {
        await client.query(
          'INSERT INTO role_grants (organisation_id, user_id, node_id, role) VALUES ($1, $2, $3, $4)',
          [org, userId, grant.node ? nodeIds.get(grant.node) : null, grant.role],
        );
      }
    }
    return { created: true, organisationId: org };
  });
}

// Run directly: node dist/db/seed.js (in Docker, inside the api container).
if (require.main === module) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('Cannot seed: DATABASE_URL must be set.');
    process.exit(1);
  }
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== 'true') {
    console.error(
      'Refusing to add demo data while NODE_ENV=production. On a development server, run it again with ALLOW_DEMO_SEED=true.',
    );
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });
  seedDemo(pool)
    .then((result) =>
      console.log(
        result.created
          ? 'Demo organisation created: 5 teams and departments, 8 people. Admin: admin@example.com'
          : 'Demo organisation already exists; nothing changed.',
      ),
    )
    .catch((error: unknown) => {
      console.error('Seeding failed:', error);
      process.exitCode = 1;
    })
    .finally(() => void pool.end());
}
