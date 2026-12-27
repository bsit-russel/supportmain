import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { PersonalTaskView } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';

describe.skipIf(!testDatabaseUrl)('personal to-do list', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function as(name: string): Promise<string> {
    const value = await withOrganisation(db.appPool, ORG, (client) =>
      createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
    );
    return `${SESSION_COOKIE}=${value}`;
  }

  const send = (method: string, path: string, cookie: string, body?: unknown) =>
    fetch(`${base}/my-tasks${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  async function list(cookie: string): Promise<PersonalTaskView[]> {
    const res = await send('GET', '', cookie);
    expect(res.status).toBe(200);
    return (await res.json()) as PersonalTaskView[];
  }

  async function add(cookie: string, body: unknown): Promise<PersonalTaskView> {
    const res = await send('POST', '', cookie, body);
    expect(res.status).toBe(201);
    return (await res.json()) as PersonalTaskView;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('adds, ticks off and edits tasks, with done ones at the bottom', async () => {
    const anika = await as('anika');
    expect(await list(anika)).toEqual([]);
    const first = await add(anika, { title: '  Order toner  ', dueDate: '2026-12-14' });
    expect(first).toMatchObject({ title: 'Order toner', dueDate: '2026-12-14', doneAt: null });
    const second = await add(anika, { title: 'Call the landlord' });
    expect(second.dueDate).toBeNull();
    // Newest first.
    expect((await list(anika)).map((t) => t.title)).toEqual(['Call the landlord', 'Order toner']);

    const done = await send('PATCH', `/${second.id}`, anika, { done: true });
    expect(done.status).toBe(200);
    expect(((await done.json()) as PersonalTaskView).doneAt).not.toBeNull();
    expect((await list(anika)).map((t) => t.title)).toEqual(['Order toner', 'Call the landlord']);

    const undone = await send('PATCH', `/${second.id}`, anika, { done: false });
    expect(((await undone.json()) as PersonalTaskView).doneAt).toBeNull();

    const edited = await send('PATCH', `/${first.id}`, anika, {
      title: 'Order toner x2',
      dueDate: null,
    });
    expect(await edited.json()).toMatchObject({ title: 'Order toner x2', dueDate: null });

    // Changing one thing leaves the rest alone.
    await send('PATCH', `/${first.id}`, anika, { dueDate: '2026-12-20' });
    const after = (await list(anika)).find((t) => t.id === first.id)!;
    expect(after).toMatchObject({ title: 'Order toner x2', dueDate: '2026-12-20' });

    expect((await send('DELETE', `/${first.id}`, anika)).status).toBe(204);
    expect((await list(anika)).map((t) => t.id)).toEqual([second.id]);
  });

  it('stores an optional reminder time, and can clear it', async () => {
    const anika = await as('anika');
    const task = await add(anika, { title: 'Ring the bank', remindAt: '2026-12-14T07:30:00.000Z' });
    expect(task.remindAt).toBe('2026-12-14T07:30:00.000Z');
    const cleared = await send('PATCH', `/${task.id}`, anika, { remindAt: null });
    expect(((await cleared.json()) as PersonalTaskView).remindAt).toBeNull();
    const kept = await send('PATCH', `/${task.id}`, anika, { title: 'Ring the bank again' });
    expect(((await kept.json()) as PersonalTaskView).remindAt).toBeNull();
    expect((await send('POST', '', anika, { title: 'x', remindAt: 'tomorrow' })).status).toBe(400);
  });

  it('stores an optional due time with the due date, and clears it with the date', async () => {
    const anika = await as('anika');
    const task = await add(anika, { title: 'Send quote', dueDate: '2026-12-15', dueTime: '14:30' });
    expect(task).toMatchObject({ dueDate: '2026-12-15', dueTime: '14:30' });
    const day = await add(anika, { title: 'Any time', dueDate: '2026-12-15' });
    expect(day.dueTime).toBeNull();
    const cleared = await send('PATCH', `/${task.id}`, anika, { dueTime: null });
    expect(await cleared.json()).toMatchObject({ dueDate: '2026-12-15', dueTime: null });
    await send('PATCH', `/${task.id}`, anika, { dueTime: '09:00' });
    const gone = await send('PATCH', `/${task.id}`, anika, { dueDate: null });
    expect(await gone.json()).toMatchObject({ dueDate: null, dueTime: null });
    // A time needs a day; neither a bad time nor a time on its own is accepted.
    expect((await send('POST', '', anika, { title: 'x', dueTime: '09:00' })).status).toBe(400);
    expect(
      (await send('POST', '', anika, { title: 'x', dueDate: '2026-12-15', dueTime: '25:00' }))
        .status,
    ).toBe(400);
    expect((await send('PATCH', `/${task.id}`, anika, { dueTime: '09:00' })).status).toBe(400);
  });

  it('refuses tasks without a title, with a bad date, or too long', async () => {
    const anika = await as('anika');
    for (const body of [
      {},
      { title: '   ' },
      { title: 'x'.repeat(201) },
      { title: 'Fine', dueDate: '14/12/2026' },
      { title: 'Fine', dueDate: '2026-13-45' },
    ]) {
      expect((await send('POST', '', anika, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('lets colleagues read a list but not change it', async () => {
    const anika = await as('anika');
    const admin = await as('admin');
    const task = await add(anika, { title: 'Visible' });
    const seen = await fetch(`${base}/colleagues/${users.get('anika')}/tasks`, {
      headers: { cookie: admin },
    });
    expect(seen.status).toBe(200);
    expect(((await seen.json()) as PersonalTaskView[]).some((t) => t.id === task.id)).toBe(true);
    // /my-tasks stays your own list, and only the owner can change it.
    expect((await list(admin)).some((t) => t.id === task.id)).toBe(false);
    expect((await send('PATCH', `/${task.id}`, admin, { done: true })).status).toBe(404);
    expect((await send('DELETE', `/${task.id}`, admin)).status).toBe(404);
    expect((await list(anika)).find((t) => t.id === task.id)?.doneAt).toBeNull();
    const people = await fetch(`${base}/colleagues`, { headers: { cookie: admin } });
    expect(people.status).toBe(200);
    expect(
      ((await people.json()) as { id: string }[]).some((p) => p.id === users.get('anika')),
    ).toBe(true);
    expect((await fetch(`${base}/colleagues`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/colleagues/00000000-0000-4000-8000-000000000000/tasks`, {
          headers: { cookie: admin },
        })
      ).status,
    ).toBe(404);
    const audit = await db.pool.query("SELECT 1 FROM audit_events WHERE action = 'tasks.viewed'");
    expect(audit.rowCount).toBeGreaterThan(0);
  });

  it('archives done tasks once the day they were ticked has ended', async () => {
    const anika = await as('anika');
    const task = await add(anika, { title: 'Old job' });
    await send('PATCH', `/${task.id}`, anika, { done: true });
    expect((await list(anika)).find((t) => t.id === task.id)?.archived).toBe(false);
    await db.pool.query(
      "UPDATE personal_tasks SET done_at = now() - interval '2 days' WHERE id = $1",
      [task.id],
    );
    expect((await list(anika)).find((t) => t.id === task.id)?.archived).toBe(true);
    // One minute either side of the last local midnight (the test org runs on Johannesburg time).
    const { rows } = await db.pool.query(
      "SELECT (date_trunc('day', now() AT TIME ZONE 'Africa/Johannesburg') AT TIME ZONE 'Africa/Johannesburg') AS midnight",
    );
    const midnight = rows[0].midnight as Date;
    for (const [offsetMs, expected] of [
      [-60_000, true],
      [60_000, false],
    ] as const) {
      await db.pool.query('UPDATE personal_tasks SET done_at = $2 WHERE id = $1', [
        task.id,
        new Date(midnight.getTime() + offsetMs),
      ]);
      expect((await list(anika)).find((t) => t.id === task.id)?.archived).toBe(expected);
    }
    const open = await add(anika, { title: 'Still open' });
    expect(open.archived).toBe(false);
  });

  it('keeps tasks to their own organisation', async () => {
    const other = (
      await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id")
    ).rows[0].id as string;
    const user = (
      await db.pool.query(
        "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, 'b@example.com', 'B') RETURNING id",
        [other],
      )
    ).rows[0].id as string;
    await db.pool.query(
      "INSERT INTO personal_tasks (organisation_id, user_id, title) VALUES ($1, $2, 'Theirs')",
      [other, user],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query('SELECT title FROM personal_tasks');
      expect(rows.map((r) => r.title)).not.toContain('Theirs');
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO personal_tasks (organisation_id, user_id, title) VALUES ($1, $2, 'Sneaky')",
          [other, user],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
    });
  });
});
