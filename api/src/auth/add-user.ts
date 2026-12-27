import { Pool } from 'pg';
import { withOrganisation } from '../db/tenant';

/**
 * Adds a person to the organisation from the server's command line, until the admin
 * screens exist. They sign in with Microsoft, or set a password with "Forgot your password?"
 * or set-password.js.
 * Usage (in Docker):
 *   docker compose exec api node dist/auth/add-user.js you@example.com "Your Name" --admin
 */
async function main(): Promise<void> {
  const [email, name, flag] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (!email || !name || !url || (flag !== undefined && flag !== '--admin')) {
    console.error('Usage: node dist/auth/add-user.js <email> "<display name>" [--admin]');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });
  try {
    const { rows } = await pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    const organisationId = rows[0]?.id;
    if (!organisationId) throw new Error('No single organisation found.');
    const message = await withOrganisation(pool, organisationId, async (client) => {
      const existing = await client.query('SELECT 1 FROM users WHERE email = $1', [email]);
      if (existing.rowCount) return `There is already a user with the email ${email}.`;
      const { rows: created } = await client.query<{ id: string }>(
        "INSERT INTO users (organisation_id, email, display_name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
        [organisationId, email, name],
      );
      if (flag === '--admin') {
        await client.query(
          "INSERT INTO role_grants (organisation_id, user_id, role) VALUES ($1, $2, 'global_admin')",
          [organisationId, created[0]!.id],
        );
      }
      return `Added ${name} <${email}>${flag ? ' as a super admin' : ''}.`;
    });
    console.log(message);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Could not add the user:', error instanceof Error ? error.message : error);
  process.exit(1);
});
