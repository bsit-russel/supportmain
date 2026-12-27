import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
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

describe.skipIf(!testDatabaseUrl)('table column preferences', () => {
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
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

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

  it('starts empty, keeps a person’s own choices and nobody else’s', async () => {
    const empty = { hidden: [], widths: {} };
    expect(await ok(await send('lerato', 'GET', '/table-preferences/agreements'))).toEqual(empty);

    const mine = { hidden: ['territory', 'prorate'], widths: { company: 12.5, type: 8 } };
    await ok(await send('lerato', 'PUT', '/table-preferences/agreements', mine));
    expect(await ok(await send('lerato', 'GET', '/table-preferences/agreements'))).toEqual(mine);
    expect(await ok(await send('anika', 'GET', '/table-preferences/agreements'))).toEqual(empty);
    expect(await ok(await send('lerato', 'GET', '/table-preferences/time-report'))).toEqual(empty);

    await ok(await send('lerato', 'PUT', '/table-preferences/agreements', empty));
    expect(await ok(await send('lerato', 'GET', '/table-preferences/agreements'))).toEqual(empty);
  });

  it('only stores known tables and well-formed choices', async () => {
    expect((await send('lerato', 'GET', '/table-preferences/anything')).status).toBe(400);
    expect(
      (await send('lerato', 'PUT', '/table-preferences/other', { hidden: [], widths: {} })).status,
    ).toBe(400);
    for (const body of [
      {},
      { hidden: [] },
      { hidden: ['a b'], widths: {} },
      { hidden: [], widths: { company: 0 } },
      { hidden: [], widths: { company: 101 } },
      { hidden: [], widths: { company: 'wide' } },
      { hidden: [], widths: {}, extra: 1 },
      { hidden: Array.from({ length: 41 }, (_, i) => `c${i}`), widths: {} },
    ]) {
      const res = await send('lerato', 'PUT', '/table-preferences/agreements', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('needs a signed-in person', async () => {
    expect((await fetch(`${base}/table-preferences/agreements`)).status).toBe(401);
  });

  it("keeps one organisation from reading another one's choices", async () => {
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
      "INSERT INTO table_preferences (organisation_id, user_id, table_key) VALUES ($1, $2, 'agreements')",
      [other, user],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query('SELECT 1 FROM table_preferences WHERE user_id = $1', [
        user,
      ]);
      expect(rows).toEqual([]);
    });
  });
});
