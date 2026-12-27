import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { HomeLayout, MyTicketCounts, TicketView } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import {
  createTestDatabase,
  testDatabaseUrl,
  type TestDatabase,
  withTicketType,
} from '../db/test-helpers';

describe.skipIf(!testDatabaseUrl)('Home dashboard layout', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();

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
    if (!cookies.has(name)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
      );
      cookies.set(name, `${SESSION_COOKIE}=${value}`);
    }
    return cookies.get(name)!;
  }

  async function send(who: string, method: string, path: string, body?: unknown) {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: await as(who),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body:
        body === undefined
          ? undefined
          : JSON.stringify(await withTicketType(db.pool, method, path, body)),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

  const create = async (who: string, body: Record<string, unknown>) =>
    ok<TicketView>(
      await send(who, 'POST', '/tickets', {
        subject: 'Printer is jammed',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: null,
        ...body,
      }),
    );

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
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

  const widgets = [
    { id: 'upcoming', w: 2, h: 2 },
    { id: 'my-tickets', w: 3, h: 1 },
  ];

  it('starts with no saved layout and keeps one on the person, not shared', async () => {
    const first = await ok<HomeLayout>(await send('lerato', 'GET', '/home-layout'));
    expect(first.widgets).toBeNull();

    await ok(await send('lerato', 'PUT', '/home-layout', { widgets }));
    const again = await ok<HomeLayout>(await send('lerato', 'GET', '/home-layout'));
    expect(again.widgets).toEqual(widgets);

    const other = await ok<HomeLayout>(await send('anika', 'GET', '/home-layout'));
    expect(other.widgets).toBeNull();
  });

  it('can be reset to the default', async () => {
    await ok(await send('lerato', 'PUT', '/home-layout', { widgets }));
    const reset = await ok<HomeLayout>(await send('lerato', 'DELETE', '/home-layout'));
    expect(reset.widgets).toBeNull();
    const again = await ok<HomeLayout>(await send('lerato', 'GET', '/home-layout'));
    expect(again.widgets).toBeNull();
  });

  it('rejects unknown modules, repeats, odd sizes and extra fields', async () => {
    const bad: unknown[] = [
      { widgets: [{ id: 'secrets', w: 1, h: 1 }] },
      {
        widgets: [
          { id: 'upcoming', w: 1, h: 1 },
          { id: 'upcoming', w: 2, h: 2 },
        ],
      },
      { widgets: [{ id: 'upcoming', w: 0, h: 1 }] },
      { widgets: [{ id: 'upcoming', w: 1.5, h: 1 }] },
      { widgets: [{ id: 'upcoming', w: 99, h: 1 }] },
      { widgets: [{ id: 'upcoming', w: 1, h: 1, x: 3 }] },
      { widgets: [{ id: 'upcoming', w: 1, h: 1, col: -1, row: 0 }] },
      { widgets: [{ id: 'upcoming', w: 1, h: 1, col: 1.5 }] },
      { widgets: 'upcoming' },
      { widgets, extra: true },
    ];
    for (const body of bad) {
      const res = await send('lerato', 'PUT', '/home-layout', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const kept = await ok<HomeLayout>(await send('lerato', 'GET', '/home-layout'));
    expect(kept.widgets).toBeNull();
  });

  it('keeps the spot a widget was dropped on', async () => {
    const placed = [
      { id: 'upcoming', w: 2, h: 2, col: 0, row: 0 },
      { id: 'clock', w: 1, h: 1, col: 2, row: 0 },
    ];
    const saved = await ok<HomeLayout>(
      await send('lerato', 'PUT', '/home-layout', { widgets: placed }),
    );
    expect(saved.widgets).toEqual(placed);
    const got = await ok<HomeLayout>(await send('lerato', 'GET', '/home-layout'));
    expect(got.widgets).toEqual(placed);
    await ok(await send('lerato', 'DELETE', '/home-layout'));
  });

  it('ignores a module that has been retired when reading a stored layout', async () => {
    await db.pool.query(
      `INSERT INTO home_layouts (organisation_id, user_id, widgets)
       VALUES ($1, $2, '[{"id":"notifications","w":2,"h":2},{"id":"upcoming","w":2,"h":2}]')
       ON CONFLICT (organisation_id, user_id) DO UPDATE SET widgets = EXCLUDED.widgets`,
      [ORG, users.get('anika')],
    );
    const got = await ok<HomeLayout>(await send('anika', 'GET', '/home-layout'));
    expect(got.widgets).toEqual([{ id: 'upcoming', w: 2, h: 2 }]);
    await ok(await send('anika', 'DELETE', '/home-layout'));
  });

  it('falls back to the default when a stored layout is no longer valid', async () => {
    await db.pool.query(
      `INSERT INTO home_layouts (organisation_id, user_id, widgets)
       VALUES ($1, $2, '[{"id":"upcoming","w":1,"h":1},{"id":"upcoming","w":2,"h":2}]')
       ON CONFLICT (organisation_id, user_id) DO UPDATE SET widgets = EXCLUDED.widgets`,
      [ORG, users.get('anika')],
    );
    const got = await ok<HomeLayout>(await send('anika', 'GET', '/home-layout'));
    expect(got.widgets).toBeNull();
  });

  it("keeps one organisation from reading or writing another one's layouts", async () => {
    const other = (
      await db.pool.query(
        "INSERT INTO organisations (name, slug) VALUES ('Other', 'other') RETURNING id",
      )
    ).rows[0].id as string;
    const user = (
      await db.pool.query(
        "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, 'b@example.com', 'B') RETURNING id",
        [other],
      )
    ).rows[0].id as string;
    await db.pool.query(
      `INSERT INTO home_layouts (organisation_id, user_id, widgets)
       VALUES ($1, $2, '[{"id":"upcoming","w":1,"h":1}]')`,
      [other, user],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query('SELECT 1 FROM home_layouts WHERE user_id = $1', [user]);
      expect(rows).toEqual([]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO home_layouts (organisation_id, user_id, widgets) VALUES ($1, $2, '[]')`,
          [other, user],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        `UPDATE home_layouts SET widgets = '[]' WHERE user_id = $1`,
        [user],
      );
      expect(update.rowCount).toBe(0);
    });
  });

  it("counts a person's own open, overdue and awaiting tickets", async () => {
    const none = await ok<MyTicketCounts>(await send('lerato', 'GET', '/tickets/my-counts'));
    expect(none).toEqual({ mine: 0, overdue: 0, awaiting: 0 });

    const ticket = await create('lerato', {});
    await db.pool.query(
      `UPDATE work_items SET assignee_user_id = $2, status = 'pending',
              due_at = now() - interval '1 day' WHERE id = $1`,
      [ticket.id, users.get('lerato')],
    );
    const counts = await ok<MyTicketCounts>(await send('lerato', 'GET', '/tickets/my-counts'));
    expect(counts).toEqual({ mine: 1, overdue: 1, awaiting: 1 });

    await db.pool.query(
      `UPDATE work_items SET status = 'resolved', closed_at = now() WHERE id = $1`,
      [ticket.id],
    );
    const after = await ok<MyTicketCounts>(await send('lerato', 'GET', '/tickets/my-counts'));
    expect(after.mine).toBe(0);
    // Someone else's counts are their own.
    const theirs = await ok<MyTicketCounts>(await send('anika', 'GET', '/tickets/my-counts'));
    expect(theirs.mine).toBe(0);
  });
});
