import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { SessionView } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { createSession, SESSION_COOKIE } from './sessions';

describe.skipIf(!testDatabaseUrl)('your sessions', () => {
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

  async function signIn(name: string, userAgent = 'Test browser'): Promise<string> {
    const value = await withOrganisation(db.appPool, ORG, (client) =>
      createSession(
        client,
        ORG,
        users.get(name)!,
        config().session,
        { userAgent, ipAddress: '192.0.2.10' },
        'password',
        true,
      ),
    );
    return `${SESSION_COOKIE}=${value}`;
  }

  const call = (method: string, path: string, cookie: string) =>
    fetch(`${base}${path}`, { method, headers: { cookie } });
  const list = async (cookie: string) =>
    (await (await call('GET', '/sessions', cookie)).json()) as SessionView[];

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

  it('lists only your own live sessions, this one first', async () => {
    const laptop = await signIn('anika', 'Laptop');
    await signIn('anika', 'Phone');
    const idle = await signIn('anika', 'Old tablet');
    await signIn('johan', 'Someone else');
    await db.pool.query(
      "UPDATE sessions SET last_seen_at = now() - interval '2 days' WHERE user_agent = 'Old tablet'",
    );
    const sessions = await list(laptop);
    expect(sessions.map((s) => [s.userAgent, s.current])).toEqual([
      ['Laptop', true],
      ['Phone', false],
    ]);
    expect(sessions[0]!.ipAddress).toBe('192.0.2.10');
    expect((await call('GET', '/sessions', idle)).status).toBe(401);
  });

  it('signs out another device, but never someone else’s session', async () => {
    const laptop = await signIn('priya', 'Laptop');
    const phone = await signIn('priya', 'Phone');
    const johan = await signIn('johan');
    const phoneId = (await list(laptop)).find((s) => s.userAgent === 'Phone')!.id;
    const johansId = (await list(johan))[0]!.id;
    expect((await call('POST', `/sessions/${johansId}/sign-out`, laptop)).status).toBe(404);
    expect((await call('GET', '/sessions', johan)).status).toBe(200);
    expect((await call('POST', `/sessions/${phoneId}/sign-out`, laptop)).status).toBe(204);
    expect((await call('GET', '/sessions', phone)).status).toBe(401);
    expect((await call('POST', '/sessions/not-an-id/sign-out', laptop)).status).toBe(404);
  });

  it('signs out everywhere else, keeping this session', async () => {
    const here = await signIn('zanele', 'Here');
    const there = await signIn('zanele', 'There');
    const elsewhere = await signIn('zanele', 'Elsewhere');
    expect((await call('POST', '/sessions/sign-out-others', here)).status).toBe(204);
    expect((await call('GET', '/sessions', there)).status).toBe(401);
    expect((await call('GET', '/sessions', elsewhere)).status).toBe(401);
    expect((await list(here)).map((s) => s.userAgent)).toEqual(['Here']);
  });
});
