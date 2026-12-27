import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { PersonView } from '@supportmain/shared';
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

describe.skipIf(!testDatabaseUrl)('Organogram for all staff', () => {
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

  it('gives staff names, titles and places only, with no email addresses', async () => {
    await db.pool.query("UPDATE users SET job_title = 'CEO' WHERE id = $1", [users.get('anika')]);
    const people = await ok<PersonView[]>(await send('lerato', 'GET', '/admin/organogram-people'));
    expect(people.length).toBeGreaterThan(1);
    for (const p of people) {
      expect(p.email).toBe('');
      expect(p.canLock).toBe(false);
      expect(p.canTitle).toBe(false);
      expect(p.globalAdmin).toBe(false);
      expect(p.signsInBothWays).toBe(false);
      expect(p.status).toBe('active');
    }
    expect(people.find((p) => p.id === users.get('anika'))?.jobTitle).toBe('CEO');
  });

  it('leaves out disabled accounts', async () => {
    await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [users.get('anika')]);
    const people = await ok<PersonView[]>(await send('lerato', 'GET', '/admin/organogram-people'));
    expect(people.some((p) => p.id === users.get('anika'))).toBe(false);
    await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [users.get('anika')]);
  });

  it('needs a signed-in person who works tickets', async () => {
    const res = await fetch(`${base}/admin/organogram-people`);
    expect(res.status).toBe(401);
  });
});
