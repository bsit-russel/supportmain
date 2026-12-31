import { createInterface } from 'node:readline/promises';
import { Pool } from 'pg';
import { withOrganisation } from '../db/tenant';
import { clearAllFailures } from './lockout';
import { hashPassword } from './passwords';

/**
 * Sets a person's password from the server's command line, for development and for
 * recovering an admin account before email password reset exists.
 * Usage (in Docker): docker compose exec api node dist/auth/set-password.js admin@example.com
 */
async function main(): Promise<void> {
  const email = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!email || !url) {
    console.error('Usage: node dist/auth/set-password.js <email>   (DATABASE_URL must be set)');
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const password = await rl.question(`New password for ${email} (at least 12 characters): `);
  rl.close();
  if (password.length < 12) {
    console.error('Not changed: the password must be at least 12 characters.');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });
  try {
    const { rows } = await pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    const organisationId = rows[0]?.id;
    if (!organisationId) throw new Error('No single organisation found.');
    const hash = await hashPassword(password);
    const updated = await withOrganisation(pool, organisationId, async (client) => {
      const result = await client.query(
        "UPDATE users SET password_hash = $1, status = 'active', failed_sign_ins = 0, locked_until = NULL WHERE email = $2 RETURNING id",
        [hash, email],
      );
      for (const row of result.rows as { id: string }[]) await clearAllFailures(client, row.id);
      return result.rowCount ?? 0;
    });
    console.log(updated ? `Password set for ${email}.` : `No user with the email ${email}.`);
    if (!updated) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Could not set the password:', error instanceof Error ? error.message : error);
  process.exit(1);
});
