import type { PgBoss } from 'pg-boss';
import type { Pool, PoolClient } from 'pg';
import { withOrganisation } from '../db/tenant';
import type { QueueName } from './queue';

/** Every job belongs to one organisation. */
export type OrganisationJobData<T extends object = object> = T & { organisationId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Queues a job for one organisation. Returns the job's ID. */
export async function sendOrganisationJob<T extends object>(
  boss: PgBoss,
  queue: QueueName,
  organisationId: string,
  data: T,
): Promise<string> {
  if (!UUID.test(organisationId)) throw new Error('A job needs a valid organisation ID');
  const id = await boss.send(queue, { ...data, organisationId });
  if (!id) throw new Error(`The job for queue "${queue}" was not queued`);
  return id;
}

/**
 * Queues a job unless one with the same key was queued in the last `seconds` (pg-boss
 * throttling). Returns false when it was skipped.
 */
export async function sendOrganisationJobOnce<T extends object>(
  boss: PgBoss,
  queue: QueueName,
  organisationId: string,
  data: T,
  key: string,
  seconds: number,
): Promise<boolean> {
  if (!UUID.test(organisationId)) throw new Error('A job needs a valid organisation ID');
  const id = await boss.send(
    queue,
    { ...data, organisationId },
    { singletonKey: `${organisationId}:${key}`, singletonSeconds: seconds },
  );
  return id !== null;
}

export type OrganisationJobHandler<T extends object> = (
  client: PoolClient,
  data: OrganisationJobData<T>,
) => Promise<void>;

/**
 * Registers the handler for a queue. Each job runs inside withOrganisation, in its own
 * transaction, so it can only see and change its own organisation's rows. A job without a
 * valid organisation ID fails without running. A handler that throws rolls back its changes,
 * and pg-boss retries the job later.
 */
export async function workOrganisationJobs<T extends object>(
  boss: PgBoss,
  pool: Pool,
  queue: QueueName,
  handler: OrganisationJobHandler<T>,
): Promise<string> {
  return boss.work<OrganisationJobData<T>>(queue, async (jobs) => {
    for (const job of jobs) {
      const organisationId = job.data?.organisationId;
      if (typeof organisationId !== 'string' || !UUID.test(organisationId)) {
        throw new Error(`Job ${job.id} on queue "${queue}" has no valid organisation ID`);
      }
      await withOrganisation(pool, organisationId, (client) => handler(client, job.data));
    }
  });
}
