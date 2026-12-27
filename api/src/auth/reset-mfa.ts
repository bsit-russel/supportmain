import { Pool } from 'pg';
import { withOrganisation } from '../db/tenant';
import { resetMfa } from './mfa.service';

/**
 * Admin reset for someone who lost their phone and their recovery codes: turns their
 * authenticator off and signs them out, so they set it up again at their next sign-in.
 * Command line until the admin screens exist. Check who is asking before using it.
 * Usage (in Docker): docker compose exec api node dist/auth/reset-mfa.js person@example.com
 */
async function main(): Promise<void> {
  const email = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!email || !url) {
    console.error('Usage: node dist/auth/reset-mfa.js <email>');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });
  try {
    const { rows } = await pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    const organisationId = rows[0]?.id;
    if (!organisationId) throw new Error('No single organisation found.');
    const done = await withOrganisation(pool, organisationId, async (client) => {
      const user = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
        email,
      ]);
      if (!user.rows[0]) return false;
      await resetMfa(client, user.rows[0].id);
      return true;
    });
    console.log(
      done
        ? `MFA reset for ${email}. They have been signed out and will set up an authenticator app at their next sign-in.`
        : `No user with the email ${email}.`,
    );
    if (!done) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Could not reset MFA:', error instanceof Error ? error.message : error);
  process.exit(1);
});
