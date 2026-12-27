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

describe.skipIf(!testDatabaseUrl)('install colours', () => {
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

  it('is public to read and only super admins change it, with an audit entry', async () => {
    const anon = async () =>
      (await (await fetch(`${base}/theme`)).json()) as { accent: string | null };
    expect(await anon()).toMatchObject({ accent: null });

    expect((await send('lerato', 'PUT', '/theme', { accent: '#1d4ed8' })).status).toBe(403);
    expect(await anon()).toMatchObject({ accent: null });

    expect(await ok(await send('admin', 'PUT', '/theme', { accent: '#1D4ED8' }))).toMatchObject({
      accent: '#1d4ed8',
    });
    expect(await anon()).toMatchObject({ accent: '#1d4ed8' });
    const audit = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'theme.changed'",
    );
    expect(audit.rows).toHaveLength(1);

    expect(await ok(await send('admin', 'DELETE', '/theme'))).toMatchObject({ accent: null });
    expect(await anon()).toMatchObject({ accent: null });
  });

  it('refuses colours that are malformed or too light for white text', async () => {
    for (const accent of ['#ffff00', 'teal', '#123', '']) {
      expect((await send('admin', 'PUT', '/theme', { accent })).status).toBe(400);
    }
    expect((await send('admin', 'PUT', '/theme', {})).status).toBe(400);
    expect((await send('admin', 'PUT', '/theme', { accent: '#1d4ed8', extra: 1 })).status).toBe(
      400,
    );
  });

  it('keeps page and card colours per slot, readable ones only', async () => {
    await ok(await send('admin', 'DELETE', '/theme'));
    const none = { lightPage: null, lightCard: null, darkPage: null, darkCard: null };
    const put = (body: unknown, who = 'admin') => send(who, 'PUT', '/theme', body);

    expect((await put({ backgrounds: { lightPage: '#EEF2F8' } }, 'lerato')).status).toBe(403);
    expect((await put({ backgrounds: { lightPage: '#333333' } })).status).toBe(400);
    expect((await put({ backgrounds: { darkCard: '#eeeeee' } })).status).toBe(400);
    expect((await put({ backgrounds: { sidebar: '#eeeeee' } })).status).toBe(400);
    expect((await put({ backgrounds: { lightPage: 'red' } })).status).toBe(400);

    await ok(await put({ backgrounds: { lightPage: '#EEF2F8' } }));
    await ok(await put({ backgrounds: { darkCard: '#141b20' } }));
    expect(await ok(await put({ accent: '#1d4ed8' }))).toEqual({
      accent: '#1d4ed8',
      backgrounds: { ...none, lightPage: '#eef2f8', darkCard: '#141b20' },
    });
    // Resetting the accent keeps the backgrounds, and the other way round.
    expect(await ok(await put({ accent: null }))).toEqual({
      accent: null,
      backgrounds: { ...none, lightPage: '#eef2f8', darkCard: '#141b20' },
    });
    expect(await ok(await put({ backgrounds: { lightPage: null, darkCard: null } }))).toEqual({
      accent: null,
      backgrounds: none,
    });
    expect((await db.pool.query('SELECT 1 FROM theme_settings')).rows).toHaveLength(0);
  });

  it("keeps one organisation from reading or writing another one's colour", async () => {
    await ok(await send('admin', 'PUT', '/theme', { accent: '#1d4ed8' }));
    const other = (
      await db.pool.query(
        "INSERT INTO organisations (name, slug) VALUES ('Other', 'other') RETURNING id",
      )
    ).rows[0].id as string;
    await db.pool.query(
      "INSERT INTO theme_settings (organisation_id, accent) VALUES ($1, '#15803d')",
      [other],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query('SELECT accent FROM theme_settings');
      expect(rows).toEqual([{ accent: '#1d4ed8' }]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO theme_settings (organisation_id, accent) VALUES ($1, '#15803d')",
          ['00000000-0000-0000-0000-000000000009'],
        ),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        "UPDATE theme_settings SET accent = '#000080' WHERE organisation_id = $1",
        [other],
      );
      expect(update.rowCount).toBe(0);
    });
  });
});
