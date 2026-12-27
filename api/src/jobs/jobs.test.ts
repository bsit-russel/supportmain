import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { sendOrganisationJob, workOrganisationJobs } from './jobs';
import { JOB_SCHEMA, QUEUES, openJobQueue } from './queue';

/** Waits until check() returns a value, or fails after a few seconds. */
async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting');
}

describe.skipIf(!testDatabaseUrl)('background jobs', () => {
  let db: TestDatabase;
  let boss: PgBoss;
  let appUrl: string;
  let orgA: string;
  let orgB: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    appUrl = db.appUrl;
    const org = 'INSERT INTO organisations (name, slug) VALUES ($1, $1) RETURNING id';
    orgA = (await db.pool.query(org, ['a'])).rows[0].id as string;
    orgB = (await db.pool.query(org, ['b'])).rows[0].id as string;
    const user = "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, $2, 'U')";
    await db.pool.query(user, [orgA, 'a1@example.com']);
    await db.pool.query(user, [orgA, 'a2@example.com']);
    await db.pool.query(user, [orgB, 'b1@example.com']);
    // The app user, exactly as the worker connects.
    boss = await openJobQueue(appUrl, { maintenance: true });
  });

  afterAll(async () => {
    await boss?.stop({ graceful: false });
    await db.drop();
  });

  it('installs the queue in its own schema, which the app user cannot change', async () => {
    const { rows } = await db.appPool.query(
      "SELECT has_schema_privilege(current_user, $1, 'CREATE') AS can_create",
      [JOB_SCHEMA],
    );
    expect(rows[0].can_create).toBe(false);
  });

  it('runs a job inside its organisation, so it only sees that organisation’s rows', async () => {
    const seen = new Map<string, number>();
    const queue = QUEUES.ping;
    await workOrganisationJobs(boss, db.appPool, queue, async (client, data) => {
      const { rows } = await client.query('SELECT count(*)::int AS n FROM users');
      seen.set(data.organisationId, rows[0].n as number);
    });
    await sendOrganisationJob(boss, queue, orgA, {});
    await sendOrganisationJob(boss, queue, orgB, {});
    await waitFor(() => (seen.size === 2 ? true : undefined));
    expect(seen.get(orgA)).toBe(2);
    expect(seen.get(orgB)).toBe(1);
    await boss.offWork(queue);
  });

  it('refuses to queue a job without a valid organisation ID', async () => {
    await expect(sendOrganisationJob(boss, QUEUES.ping, 'not-a-uuid', {})).rejects.toThrow(
      /valid organisation ID/,
    );
  });

  it('fails a job that reached the queue without an organisation ID, without running it', async () => {
    let ran = false;
    await workOrganisationJobs(boss, db.appPool, QUEUES.ping, async () => {
      ran = true;
    });
    const id = await boss.send(QUEUES.ping, {}, { retryLimit: 0 });
    const job = await waitFor(async () => {
      const found = await boss.getJobById(QUEUES.ping, id!);
      return found?.state === 'failed' ? found : undefined;
    });
    expect(job.state).toBe('failed');
    expect(ran).toBe(false);
    await boss.offWork(QUEUES.ping);
  });

  it('rolls back a job’s changes when it fails', async () => {
    await workOrganisationJobs(boss, db.appPool, QUEUES.ping, async (client) => {
      await client.query("UPDATE users SET display_name = 'changed'");
      throw new Error('boom');
    });
    const id = await sendOrganisationJob(boss, QUEUES.ping, orgA, {});
    await waitFor(async () => {
      const found = await boss.getJobById(QUEUES.ping, id);
      return found && found.state !== 'created' && found.state !== 'active' ? found : undefined;
    });
    await boss.offWork(QUEUES.ping);
    const { rows } = await db.pool.query(
      "SELECT count(*)::int AS n FROM users WHERE display_name = 'changed'",
    );
    expect(rows[0].n).toBe(0);
  });
});
