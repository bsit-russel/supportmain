import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { TaskRemindersService } from './reminders.service';

describe.skipIf(!testDatabaseUrl)('task reminders', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let service: TaskRemindersService;
  let anika: string;
  let johan: string;

  async function task(user: string, title: string, remindAt: string, extra = ''): Promise<string> {
    return (
      await db.pool.query(
        `INSERT INTO personal_tasks (organisation_id, user_id, title, remind_at ${extra ? ', ' + extra.split('=')[0] : ''})
         VALUES ($1, $2, $3, $4::timestamptz ${extra ? ', ' + extra.split('=')[1] : ''}) RETURNING id`,
        [ORG, user, title, remindAt],
      )
    ).rows[0].id as string;
  }
  const notes = async (user: string) =>
    (
      await db.pool.query(
        "SELECT kind, title, body, ticket_id FROM notifications WHERE user_id = $1 AND kind = 'reminder'",
        [user],
      )
    ).rows;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    const ids = new Map<string, string>();
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      ids.set((row.email as string).split('@')[0]!, row.id);
    }
    anika = ids.get('anika')!;
    johan = ids.get('johan')!;
    const config = loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    service = app.get(TaskRemindersService);
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('notifies the owner once when a reminder comes due', async () => {
    await task(anika, 'Call the supplier', ago(1));
    await task(anika, 'Not yet', new Date(Date.now() + 3_600_000).toISOString());
    await task(anika, 'Far too late', ago(60 * 30));
    await task(anika, 'Ticked off', ago(1), 'done_at=now()');
    expect(await service.sweep()).toBe(1);
    expect(await notes(anika)).toEqual([
      { kind: 'reminder', title: 'Task reminder', body: 'Call the supplier', ticket_id: null },
    ]);
    // Nothing goes out twice.
    expect(await service.sweep()).toBe(0);
    expect(await notes(anika)).toHaveLength(1);
    expect(await notes(johan)).toEqual([]);
  });

  it('sends again when the reminder time is changed', async () => {
    const id = await task(johan, 'Renew licence', ago(2));
    await service.sweep();
    expect(await notes(johan)).toHaveLength(1);
    await db.pool.query('UPDATE personal_tasks SET remind_at = $2 WHERE id = $1', [id, ago(1)]);
    await service.sweep();
    expect(await notes(johan)).toHaveLength(2);
  });

  it('does not remind a disabled person', async () => {
    await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [johan]);
    await task(johan, 'While away', ago(1));
    expect(await service.sweep()).toBe(0);
  });
});
