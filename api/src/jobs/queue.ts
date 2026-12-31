import { PgBoss } from 'pg-boss';
import { Client } from 'pg';

/**
 * Background jobs use pg-boss, which keeps its queue in PostgreSQL (no Redis needed).
 *
 * Its tables live in their own schema, `pgboss`. They hold queue bookkeeping, not
 * organisation data, so they are outside the "every table has an organisation ID" rule
 * (which covers the `public` schema). Instead, every job carries an organisationId, and
 * the worker runs each job inside withOrganisation, so row-level security still decides
 * which rows the job can touch. See jobs.ts.
 */
export const JOB_SCHEMA = 'pgboss';

/** Every queue the app uses. New queues are added here, and the migrate step creates them. */
export const QUEUES = {
  /** A do-nothing job used to check that the worker is alive. */
  ping: 'ping',
  /** Creates a password reset link and emails it. */
  passwordResetEmail: 'password-reset-email',
  /** Creates an invitation link and emails it. */
  inviteEmail: 'invite-email',
  /** Tells the old address that an account's email address was changed. */
  emailChangedEmail: 'email-changed-email',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * Installs or upgrades pg-boss's tables and creates the app's queues, as the database owner.
 * Then lets the limited app user use them (read and write rows, but not change structure).
 * Runs in the one-off migrate step, after the app's own migrations.
 */
export async function installJobQueue(adminUrl: string, appRole: string): Promise<void> {
  const boss = new PgBoss({
    connectionString: adminUrl,
    schema: JOB_SCHEMA,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', (error) => console.error('Job queue set-up error:', error));
  await boss.start();
  try {
    for (const name of Object.values(QUEUES)) {
      await boss.createQueue(name);
    }
  } finally {
    await boss.stop({ graceful: false });
  }

  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const role = client.escapeIdentifier(appRole);
    const schema = client.escapeIdentifier(JOB_SCHEMA);
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`,
    );
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${role}`);
  } finally {
    await client.end();
  }
}

export interface JobQueueOptions {
  /** True only in the worker process: it also runs pg-boss's housekeeping (expiring and archiving jobs). */
  maintenance?: boolean;
}

/**
 * Opens the job queue as the app user. It never changes the queue's structure; that is
 * done by installJobQueue in the migrate step.
 */
export async function openJobQueue(
  databaseUrl: string,
  options: JobQueueOptions = {},
): Promise<PgBoss> {
  const maintenance = options.maintenance ?? false;
  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: JOB_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: maintenance,
    schedule: maintenance,
    reindex: false,
    registerInstance: false,
  });
  boss.on('error', (error) => console.error('Job queue error:', error));
  await boss.start();
  return boss;
}
