import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { QuickTimerResponse } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { QuickTimerSweep } from './quick-timer';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import {
  createTestDatabase,
  testDatabaseUrl,
  type TestDatabase,
  withTicketType,
} from '../db/test-helpers';

describe.skipIf(!testDatabaseUrl)('Quick timer', () => {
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

  it('starts empty and keeps one timer per person, not shared', async () => {
    expect(
      ((await (await send('lerato', 'GET', '/quick-timer')).json()) as QuickTimerResponse).timer,
    ).toBeNull();
    const t = await (
      await ok<QuickTimerResponse>(
        await send('lerato', 'PUT', '/quick-timer', { kind: 'countdown', seconds: 300 }),
      )
    ).timer!;
    expect(t.state).toBe('running');
    expect(new Date(t.firesAt!).getTime() - new Date(t.serverNow).getTime()).toBeGreaterThan(
      290_000,
    );
    expect(
      ((await (await send('anika', 'GET', '/quick-timer')).json()) as QuickTimerResponse).timer,
    ).toBeNull();
    // Starting another replaces it.
    const again = await (
      await ok<QuickTimerResponse>(
        await send('lerato', 'PUT', '/quick-timer', { kind: 'countdown', seconds: 60 }),
      )
    ).timer!;
    expect(new Date(again.firesAt!).getTime()).toBeLessThan(new Date(t.firesAt!).getTime());
    const rows = await db.pool.query('SELECT 1 FROM quick_timers WHERE user_id = $1', [
      users.get('lerato'),
    ]);
    expect(rows.rowCount).toBe(1);
  });

  it('pauses and resumes a countdown, and not an alarm', async () => {
    await ok(await send('lerato', 'PUT', '/quick-timer', { kind: 'countdown', seconds: 600 }));
    const paused = await (
      await ok<QuickTimerResponse>(await send('lerato', 'POST', '/quick-timer/pause'))
    ).timer!;
    expect(paused.state).toBe('paused');
    expect(paused.remainingMs).toBeGreaterThan(590_000);
    expect((await send('lerato', 'POST', '/quick-timer/pause')).status).toBe(409);
    const resumed = await (
      await ok<QuickTimerResponse>(await send('lerato', 'POST', '/quick-timer/resume'))
    ).timer!;
    expect(resumed.state).toBe('running');
    expect((await send('lerato', 'POST', '/quick-timer/resume')).status).toBe(409);

    const soon = new Date(Date.now() + 3_600_000).toISOString();
    await ok(await send('lerato', 'PUT', '/quick-timer', { kind: 'alarm', at: soon }));
    expect((await send('lerato', 'POST', '/quick-timer/pause')).status).toBe(409);
  });

  it('refuses silly timers', async () => {
    const bad = [
      { kind: 'countdown', seconds: 0 },
      { kind: 'countdown', seconds: 90_000 },
      { kind: 'countdown', seconds: 1.5 },
      { kind: 'alarm', at: 'tomorrow' },
      { kind: 'alarm', at: new Date(Date.now() - 1000).toISOString() },
      { kind: 'alarm', at: new Date(Date.now() + 3 * 86_400_000).toISOString() },
      { kind: 'countdown', seconds: 10, extra: 1 },
    ];
    for (const body of bad) {
      expect((await send('lerato', 'PUT', '/quick-timer', body)).status, JSON.stringify(body)).toBe(
        400,
      );
    }
  });

  it('rings once through the sweep, and cancelling clears it', async () => {
    await ok(await send('anika', 'PUT', '/quick-timer', { kind: 'countdown', seconds: 600 }));
    await db.pool.query(
      "UPDATE quick_timers SET fires_at = now() - interval '2 seconds' WHERE user_id = $1",
      [users.get('anika')],
    );
    const sweep = app.get(QuickTimerSweep);
    expect(await sweep.sweep()).toBe(1);
    expect(await sweep.sweep()).toBe(0);
    const t = await (
      await ok<QuickTimerResponse>(await send('anika', 'GET', '/quick-timer'))
    ).timer!;
    expect(t.state).toBe('done');
    const note = await db.pool.query(
      "SELECT title FROM notifications WHERE user_id = $1 AND kind = 'reminder'",
      [users.get('anika')],
    );
    expect(note.rows.map((r) => r.title)).toEqual(['Timer finished']);
    expect((await send('anika', 'DELETE', '/quick-timer')).status).toBe(204);
    expect(
      ((await (await send('anika', 'GET', '/quick-timer')).json()) as QuickTimerResponse).timer,
    ).toBeNull();
  });

  it('does not ring for a timer that ran out long ago', async () => {
    await ok(await send('lerato', 'PUT', '/quick-timer', { kind: 'countdown', seconds: 60 }));
    await db.pool.query(
      "UPDATE quick_timers SET fires_at = now() - interval '3 hours' WHERE user_id = $1",
      [users.get('lerato')],
    );
    expect(await app.get(QuickTimerSweep).sweep()).toBe(0);
  });

  it("keeps one organisation from reading or writing another one's timers", async () => {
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
      `INSERT INTO quick_timers (organisation_id, user_id, kind, fires_at)
       VALUES ($1, $2, 'countdown', now() + interval '1 minute')`,
      [other, user],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query('SELECT 1 FROM quick_timers WHERE user_id = $1', [user]);
      expect(rows).toEqual([]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO quick_timers (organisation_id, user_id, kind, fires_at)
           VALUES ($1, $2, 'countdown', now())`,
          [other, user],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      const update = await client.query(
        `UPDATE quick_timers SET kind = 'alarm' WHERE user_id = $1`,
        [user],
      );
      expect(update.rowCount).toBe(0);
    });
  });
});
