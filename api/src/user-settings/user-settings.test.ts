import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { UserSettings } from '@supportmain/shared';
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

describe.skipIf(!testDatabaseUrl)('User settings', () => {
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

  it('starts with the browser-scrollbar option off and keeps it on the person', async () => {
    const first = await ok<UserSettings>(await send('lerato', 'GET', '/user-settings'));
    expect(first).toEqual({ nativeScrollbars: false, planView: 'board' });

    await ok(await send('lerato', 'PUT', '/user-settings', { nativeScrollbars: true }));
    const again = await ok<UserSettings>(await send('lerato', 'GET', '/user-settings'));
    expect(again).toEqual({ nativeScrollbars: true, planView: 'board' });

    const other = await ok<UserSettings>(await send('anika', 'GET', '/user-settings'));
    expect(other).toEqual({ nativeScrollbars: false, planView: 'board' });

    await ok(await send('lerato', 'PUT', '/user-settings', { nativeScrollbars: false }));
    const off = await ok<UserSettings>(await send('lerato', 'GET', '/user-settings'));
    expect(off).toEqual({ nativeScrollbars: false, planView: 'board' });
  });

  it('remembers the plan view and keeps the other options when one is saved', async () => {
    await ok(await send('lerato', 'PUT', '/user-settings', { nativeScrollbars: true }));
    await ok(await send('lerato', 'PUT', '/user-settings', { planView: 'list' }));
    expect(await ok(await send('lerato', 'GET', '/user-settings'))).toEqual({
      nativeScrollbars: true,
      planView: 'list',
    });
    expect((await send('lerato', 'PUT', '/user-settings', { planView: 'grid' })).status).toBe(400);
    await ok(
      await send('lerato', 'PUT', '/user-settings', { nativeScrollbars: false, planView: 'board' }),
    );
  });

  it('rejects anything but the known option as a true or false', async () => {
    for (const body of [
      {},
      { nativeScrollbars: 'yes' },
      { nativeScrollbars: true, extra: 1 },
      { nativeScrollbars: null },
    ]) {
      const res = await send('lerato', 'PUT', '/user-settings', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('needs a signed-in person', async () => {
    expect((await fetch(`${base}/user-settings`)).status).toBe(401);
    const put = await fetch(`${base}/user-settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nativeScrollbars: true }),
    });
    expect(put.status).toBe(401);
  });

  it("keeps one organisation from reading or writing another one's settings", async () => {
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
      'INSERT INTO user_settings (organisation_id, user_id, native_scrollbars) VALUES ($1, $2, true)',
      [other, user],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query('SELECT 1 FROM user_settings WHERE user_id = $1', [user]);
      expect(rows).toEqual([]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          'INSERT INTO user_settings (organisation_id, user_id, native_scrollbars) VALUES ($1, $2, true)',
          [other, user],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        'UPDATE user_settings SET native_scrollbars = false WHERE user_id = $1',
        [user],
      );
      expect(update.rowCount).toBe(0);
    });
  });
});
