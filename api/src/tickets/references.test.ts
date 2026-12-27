import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { withOrganisation } from '../db/tenant';
import {
  assignReference,
  findByReference,
  formatReference,
  parseReference,
  type ReferencePrefix,
} from './references';

describe('reading and writing references', () => {
  it('writes them as the day and that day’s count, with K- for tasks', () => {
    expect(formatReference({ prefix: 'T', number: 2612100001 })).toBe('261210-0001');
    expect(formatReference({ prefix: 'T', number: 2612100042 })).toBe('261210-0042');
    expect(formatReference({ prefix: 'K', number: 2612100001 })).toBe('K-261210-0001');
    // The old style, which older tickets keep as a former reference.
    expect(formatReference({ prefix: 'T', number: 1042 })).toBe('T-1042');
  });

  it('reads them the way people type and quote them', () => {
    for (const text of [
      '261210-0001',
      '2612100001',
      '#261210-0001',
      '[261210-0001]',
      ' 261210-0001 ',
      'T-261210-0001',
    ]) {
      expect(parseReference(text), text).toEqual({ prefix: 'T', number: 2612100001 });
    }
    expect(parseReference('k-261210-0007')).toEqual({ prefix: 'K', number: 2612100007 });
    for (const text of ['Ticket #261210-0001', 'ticket 261210-0001', '[Ticket #261210-0001]']) {
      expect(parseReference(text), text).toEqual({ prefix: 'T', number: 2612100001 });
    }
    for (const text of ['Task #261210-0007', 'task #K-261210-0007']) {
      expect(parseReference(text), text).toEqual({ prefix: 'K', number: 2612100007 });
    }
    expect(parseReference('Ticket #K-261210-0007')).toBeNull();
    expect(parseReference('Ticket #T-1042')).toBeNull();
    for (const text of ['T-1042', 't-1042', 'T1042', '#T-1042', '[T-1042]', ' T-1042 ']) {
      expect(parseReference(text), text).toEqual({ prefix: 'T', number: 1042 });
    }
    expect(parseReference('k-7')).toEqual({ prefix: 'K', number: 7 });
    for (const text of [
      'X-1042',
      'T-',
      'T-0',
      'T-12a',
      '1042',
      'T--1',
      '261210-0000',
      '261210-001',
      '26121-0001',
    ]) {
      expect(parseReference(text), text).toBeNull();
    }
  });
});

describe.skipIf(!testDatabaseUrl)('readable references in the database', () => {
  let db: TestDatabase;
  let orgA: string;
  let orgB: string;

  async function one(sql: string, params: unknown[]): Promise<string> {
    const result = await db.pool.query(sql, params);
    return result.rows[0].id as string;
  }

  const newItem = (org: string, kind: 'ticket' | 'task' = 'ticket') =>
    one(
      "INSERT INTO work_items (organisation_id, kind, subject) VALUES ($1, $2, 'Item') RETURNING id",
      [org, kind],
    );

  const assign = (org: string, item: string, prefix: ReferencePrefix = 'T') =>
    withOrganisation(db.appPool, org, (client) => assignReference(client, org, item, prefix));

  beforeAll(async () => {
    db = await createTestDatabase();
    orgA = await one("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id", []);
    orgB = await one("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id", []);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('numbers each day from 0001, separately in each organisation', async () => {
    const today = await db.pool.query<{ day: string }>(
      "SELECT to_char(now() AT TIME ZONE 'Africa/Johannesburg', 'YYMMDD') AS day",
    );
    const day = today.rows[0]!.day;
    const first = await assign(orgA, await newItem(orgA));
    const second = await assign(orgA, await newItem(orgA));
    const otherOrg = await assign(orgB, await newItem(orgB));
    expect([first, second, otherOrg].map(formatReference)).toEqual([
      `${day}-0001`,
      `${day}-0002`,
      `${day}-0001`,
    ]);
    const task = await assign(orgA, await newItem(orgA, 'task'), 'K');
    expect(formatReference(task)).toBe(`K-${day}-0001`);
  });

  it('starts again at 0001 on a new day, and never goes backwards', async () => {
    const org = await one(
      "INSERT INTO organisations (name, slug) VALUES ('C', 'c') RETURNING id",
      [],
    );
    // Yesterday's last ticket was 0042.
    await db.pool.query(
      `INSERT INTO reference_counters (organisation_id, prefix, last_number)
       VALUES ($1, 'T', to_char(now() AT TIME ZONE 'Africa/Johannesburg' - interval '1 day',
                                'YYMMDD')::bigint * 10000 + 42)`,
      [org],
    );
    expect(formatReference(await assign(org, await newItem(org)))).toMatch(/-0001$/);
    // A counter ahead of today (a clock put back) carries on rather than repeat a number.
    await db.pool.query(
      'UPDATE reference_counters SET last_number = 9912310005 WHERE organisation_id = $1',
      [org],
    );
    expect(formatReference(await assign(org, await newItem(org)))).toBe('991231-0006');
  });

  it('never hands out the same number twice, even when many arrive at once', async () => {
    const items = await Promise.all(Array.from({ length: 20 }, () => newItem(orgA)));
    const refs = await Promise.all(items.map((item) => assign(orgA, item)));
    const numbers = refs.map((r) => r.number);
    expect(new Set(numbers).size).toBe(20);
  });

  it('does not use up a number when the change is cancelled', async () => {
    const before = await assign(orgA, await newItem(orgA));
    const item = await newItem(orgA);
    await expect(
      withOrganisation(db.appPool, orgA, async (client) => {
        await assignReference(client, orgA, item, 'T');
        throw new Error('cancelled');
      }),
    ).rejects.toThrow('cancelled');
    const after = await assign(orgA, item);
    expect(after.number).toBe(before.number + 1);
  });

  it('keeps the old reference working when a ticket becomes a task', async () => {
    const item = await newItem(orgA);
    const ticketRef = await assign(orgA, item, 'T');
    const taskRef = await assign(orgA, item, 'K');
    await withOrganisation(db.appPool, orgA, async (client) => {
      for (const ref of [ticketRef, taskRef]) {
        expect(await findByReference(client, ref)).toEqual({ workItemId: item, current: taskRef });
      }
      expect(await findByReference(client, { prefix: 'T', number: 2_001_010_001 })).toBeNull();
    });
  });

  it('never lets the app delete or renumber a reference', async () => {
    const item = await newItem(orgA);
    const ref = await assign(orgA, item);
    await withOrganisation(db.appPool, orgA, async (client) => {
      await client.query('SAVEPOINT s');
      await expect(
        client.query('DELETE FROM work_item_references WHERE work_item_id = $1', [item]),
      ).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(
        client.query('UPDATE work_item_references SET number = 1 WHERE work_item_id = $1', [item]),
      ).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(client.query('DELETE FROM reference_counters')).rejects.toThrow(
        /permission denied/,
      );
    });
    // Nor can the item be deleted out from under its reference.
    await expect(db.pool.query('DELETE FROM work_items WHERE id = $1', [item])).rejects.toThrow(
      /work_item_references_work_item_fk/,
    );
    expect(ref.number).toBeGreaterThan(1000);
  });

  it("never finds another organisation's items by reference", async () => {
    const itemB = await newItem(orgB);
    const refB = await assign(orgB, itemB);
    await withOrganisation(db.appPool, orgA, async (client) => {
      const found = await findByReference(client, refB);
      expect(found?.workItemId).not.toBe(itemB);
      for (const table of ['work_item_references', 'reference_counters']) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS total, count(*) FILTER (WHERE organisation_id = $1)::int AS own
           FROM ${table}`,
          [orgA],
        );
        expect(rows[0].total, table).toBe(rows[0].own);
      }
    });
  });
});
