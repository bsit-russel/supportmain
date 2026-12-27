import type { Pool, PoolClient } from 'pg';

/**
 * Runs work for one organisation. Every request handler and every background job must go
 * through this: it opens a transaction and sets the organisation that row-level security
 * checks, so the work can only see and change that organisation's rows. The setting lasts
 * only for the transaction.
 */
export async function withOrganisation<T>(
  pool: Pool,
  organisationId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.organisation_id', $1, true)", [organisationId]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
