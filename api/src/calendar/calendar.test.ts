import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CalendarResponse } from '@supportmain/shared';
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

describe.skipIf(!testDatabaseUrl)('calendar', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  let counter = 0;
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

  async function ticket(
    assignee: string,
    fields: { status?: string; due?: string; start?: string; end?: string },
  ): Promise<string> {
    counter += 1;
    const id = (
      await db.pool.query(
        `INSERT INTO work_items (organisation_id, kind, subject, status, assignee_user_id, due_at,
                                 scheduled_start, scheduled_end, closed_at)
         VALUES ($1, 'ticket', $2, $3::work_item_status, $4, $5, $6, $7,
                 CASE WHEN $3::text = 'open' THEN NULL ELSE now() END) RETURNING id`,
        [
          ORG,
          `Ticket ${counter}`,
          fields.status ?? 'open',
          users.get(assignee),
          fields.due ?? null,
          fields.start ?? null,
          fields.end ?? null,
        ],
      )
    ).rows[0].id as string;
    await db.pool.query('INSERT INTO tickets (organisation_id, work_item_id) VALUES ($1, $2)', [
      ORG,
      id,
    ]);
    await db.pool.query(
      "INSERT INTO work_item_references (organisation_id, prefix, number, work_item_id) VALUES ($1, 'T', $2, $3)",
      [ORG, 2612110000 + counter, id],
    );
    return id;
  }

  const get = (cookie: string, params: Record<string, string>) =>
    fetch(`${base}/calendar?${new URLSearchParams(params).toString()}`, { headers: { cookie } });

  const week = { from: '2026-12-14T00:00:00+02:00', to: '2026-12-21T00:00:00+02:00' };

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

  it('lists a person’s ticket due times, booked slots and open tasks in the range', async () => {
    const anika = await as('anika');
    await ticket('anika', { due: '2026-12-15T08:00:00Z' });
    await ticket('anika', { start: '2026-12-16T07:00:00Z', end: '2026-12-16T09:00:00Z' });
    // Outside the range, finished, or someone else's: all left out.
    await ticket('anika', { due: '2026-12-30T08:00:00Z' });
    await ticket('anika', { due: '2026-12-15T08:00:00Z', status: 'resolved' });
    await ticket('johan', { due: '2026-12-15T08:00:00Z' });
    const timed = await db.pool.query(
      `INSERT INTO personal_tasks (organisation_id, user_id, title, due_date, due_time)
       VALUES ($1, $2, 'Timed', '2026-12-17', '14:30') RETURNING id`,
      [ORG, users.get('anika')],
    );
    await db.pool.query(
      `INSERT INTO personal_tasks (organisation_id, user_id, title, due_date)
       VALUES ($1, $2, 'All day', '2026-12-18')`,
      [ORG, users.get('anika')],
    );
    await db.pool.query(
      `INSERT INTO personal_tasks (organisation_id, user_id, title, due_date, done_at)
       VALUES ($1, $2, 'Finished', '2026-12-18', now())`,
      [ORG, users.get('anika')],
    );
    expect(timed.rowCount).toBe(1);
    // A task with only a reminder shows at the reminder time.
    await db.pool.query(
      `INSERT INTO personal_tasks (organisation_id, user_id, title, remind_at)
       VALUES ($1, $2, 'Reminder only', '2026-12-16T12:00:00Z')`,
      [ORG, users.get('anika')],
    );

    const res = await get(anika, week);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CalendarResponse;
    expect(body.items.find((i) => i.title === 'Timed')?.remindAt).toBeNull();
    expect(body.person?.displayName).toBe('Anika van der Merwe');
    expect(body.items.map((i) => `${i.kind}:${i.why}`)).toEqual([
      'task:reminder',
      'ticket:due',
      'ticket:scheduled',
      'task:task',
      'task:task',
    ]);
    expect(body.items[0]).toMatchObject({
      title: 'Reminder only',
      start: '2026-12-16T12:00:00.000Z',
    });
    expect(body.items[1]).toMatchObject({ allDay: false, end: null, reference: '261211-0001' });
    // 14:30 in Johannesburg is 12:30 UTC; an untimed task is all day, on its own day.
    expect(body.items[3]).toMatchObject({
      title: 'Timed',
      start: '2026-12-17T12:30:00.000Z',
      allDay: false,
      date: '2026-12-17',
    });
    expect(body.items[4]).toMatchObject({
      title: 'All day',
      start: '2026-12-17T22:00:00.000Z',
      allDay: true,
      date: '2026-12-18',
    });
  });

  it('shows a booking that runs past midnight on the days it covers', async () => {
    const thabo = await as('thabo');
    await ticket('thabo', { start: '2026-12-14T20:00:00Z', end: '2026-12-15T03:00:00Z' });
    const res = await get(thabo, {
      from: '2026-12-15T00:00:00+02:00',
      to: '2026-12-16T00:00:00+02:00',
    });
    const body = (await res.json()) as CalendarResponse;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ why: 'scheduled', end: '2026-12-15T03:00:00.000Z' });
  });

  it('lets people who work tickets look at a colleague, and records it', async () => {
    const admin = await as('admin');
    const lerato = await as('lerato');
    const before = await db.pool.query("SELECT 1 FROM audit_events WHERE action = 'tasks.viewed'");
    const res = await get(lerato, { ...week, userId: users.get('anika')! });
    expect(res.status).toBe(200);
    expect(((await res.json()) as CalendarResponse).person?.id).toBe(users.get('anika'));
    // Looking at your own is not worth an entry.
    await get(lerato, { ...week, userId: users.get('lerato')! });
    const after = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'tasks.viewed'",
    );
    expect(after.rowCount).toBe((before.rowCount ?? 0) + 1);
    expect(after.rows.at(-1).details).toMatchObject({ via: 'calendar' });
    expect((await get(admin, { ...week, userId: users.get('anika')! })).status).toBe(200);
  });

  it('hides disabled and unknown people, and refuses bad ranges and signed-out callers', async () => {
    const lerato = await as('lerato');
    await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [users.get('johan')]);
    expect((await get(lerato, { ...week, userId: users.get('johan')! })).status).toBe(404);
    const nobody = '00000000-0000-4000-8000-000000000000';
    expect((await get(lerato, { ...week, userId: nobody })).status).toBe(404);
    expect((await get(lerato, { from: week.to, to: week.from })).status).toBe(400);
    expect(
      (await get(lerato, { from: '2026-01-01T00:00:00Z', to: '2026-12-31T00:00:00Z' })).status,
    ).toBe(400);
    expect((await get(lerato, { from: 'yesterday', to: 'today' })).status).toBe(400);
    expect((await fetch(`${base}/calendar?${new URLSearchParams(week)}`)).status).toBe(401);
  });

  it('shows a whole team or department together, and records it', async () => {
    const lerato = await as('lerato');
    // A department with a team under it: people in the team count as in the department.
    const dept = (
      await db.pool.query(
        `SELECT p.id AS dept, c.id AS team FROM tree_nodes c
         JOIN tree_nodes p ON p.id = c.parent_id AND p.kind = 'department'
         WHERE c.kind = 'team' LIMIT 1`,
      )
    ).rows[0] as { dept: string; team: string };
    const member = (
      await db.pool.query(
        `SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id
         WHERE m.node_id = $1 AND u.status = 'active' LIMIT 1`,
        [dept.team],
      )
    ).rows[0].id as string;
    const outsider = (
      await db.pool.query(
        `SELECT u.id FROM users u WHERE u.status = 'active' AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
           AND NOT EXISTS (SELECT 1 FROM memberships m JOIN tree_nodes t ON t.id = m.node_id
                           WHERE m.user_id = u.id AND (t.id = $1 OR t.parent_id = $1)) LIMIT 1`,
        [dept.dept],
      )
    ).rows[0]?.id as string | undefined;
    const mine = await db.pool.query(
      `INSERT INTO personal_tasks (organisation_id, user_id, title, due_date)
       VALUES ($1, $2, 'Group task', '2026-12-17') RETURNING id`,
      [ORG, member],
    );
    expect(mine.rowCount).toBe(1);
    if (outsider) {
      await db.pool.query(
        `INSERT INTO personal_tasks (organisation_id, user_id, title, due_date)
         VALUES ($1, $2, 'Elsewhere task', '2026-12-17')`,
        [ORG, outsider],
      );
    }
    const before = await db.pool.query("SELECT 1 FROM audit_events WHERE action = 'tasks.viewed'");
    for (const node of [dept.team, dept.dept]) {
      const res = await get(lerato, { ...week, nodeId: node });
      expect(res.status).toBe(200);
      const body = (await res.json()) as CalendarResponse;
      expect(body.person).toBeNull();
      expect(body.node?.id).toBe(node);
      const titles = body.items.map((i) => i.title);
      expect(titles).toContain('Group task');
      expect(titles).not.toContain('Elsewhere task');
      expect(body.items.find((i) => i.title === 'Group task')?.owner.id).toBe(member);
    }
    const after = await db.pool.query("SELECT 1 FROM audit_events WHERE action = 'tasks.viewed'");
    expect(after.rowCount).toBe((before.rowCount ?? 0) + 2);
    // One person or one group, not both; and an unknown group is not found.
    expect((await get(lerato, { ...week, nodeId: dept.team, userId: member })).status).toBe(400);
    expect(
      (await get(lerato, { ...week, nodeId: '00000000-0000-4000-8000-000000000000' })).status,
    ).toBe(404);
  });
});
