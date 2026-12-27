import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TicketChange, TicketView, TimeEntryView } from '@supportmain/shared';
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
import { checkTimes } from './time.service';

describe('checking logged times', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const check = (start: string, end: string) => () =>
    checkTimes(new Date(start), new Date(end), now);

  it('accepts a normal entry, and one ending a moment from now (clocks differ)', () => {
    expect(check('2026-12-10T08:00:00Z', '2026-12-10T09:30:00Z')).not.toThrow();
    expect(check('2026-12-10T11:00:00Z', '2026-12-10T12:04:00Z')).not.toThrow();
  });

  it('refuses an end before the start, more than a day, or time not yet spent', () => {
    expect(check('2026-12-10T09:00:00Z', '2026-12-10T09:00:00Z')).toThrow(/after the start/);
    expect(check('2026-12-10T09:00:00Z', '2026-12-10T08:00:00Z')).toThrow(/after the start/);
    expect(check('2026-12-08T09:00:00Z', '2026-12-09T09:01:00Z')).toThrow(/24 hours/);
    expect(check('2026-12-10T11:00:00Z', '2026-12-10T12:10:00Z')).toThrow(/once it has been/);
    expect(check('nonsense', '2026-12-10T12:00:00Z')).toThrow(/start and an end/);
  });
});

describe.skipIf(!testDatabaseUrl)('time on tickets', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let ticket: TicketView;
  let other: TicketView;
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

  const log = (who: string, t: TicketView, body: Record<string, unknown>) =>
    send(who, 'POST', `/tickets/${t.reference}/time`, body);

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
    const create = (subject: string) =>
      send('anika', 'POST', '/tickets', {
        subject,
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }).then((res) => ok<TicketView>(res));
    ticket = await create('Server is slow');
    other = await create('Printer');
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('works out the duration, rounding part-minutes up, billable unless said otherwise', async () => {
    // South African time (UTC+2) is stored as the same moment.
    const entry = await ok<TimeEntryView>(
      await log('anika', ticket, {
        startedAt: '2026-12-01T08:00:00+02:00',
        endedAt: '2026-12-01T09:30:30+02:00',
        note: '  Checked the disks  ',
      }),
    );
    expect(entry).toMatchObject({
      user: { displayName: 'Anika van der Merwe' },
      startedAt: '2026-12-01T06:00:00.000Z',
      durationMinutes: 91,
      billable: true,
      onSite: false,
      note: 'Checked the disks',
    });
  });

  it("refuses time that overlaps the same person's other time, on any ticket", async () => {
    const overlapping = await log('anika', other, {
      startedAt: '2026-12-01T09:00:00+02:00',
      endedAt: '2026-12-01T10:00:00+02:00',
    });
    expect(overlapping.status).toBe(409);
    // Right after is fine, and so is someone else at the same time.
    expect(
      (
        await log('anika', other, {
          startedAt: '2026-12-01T09:30:30+02:00',
          endedAt: '2026-12-01T10:00:00+02:00',
          billable: false,
          onSite: true,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await log('thabo', ticket, {
          startedAt: '2026-12-01T08:00:00+02:00',
          endedAt: '2026-12-01T09:00:00+02:00',
        })
      ).status,
    ).toBe(201);
  });

  it('keeps time on tickets to the people who work them', async () => {
    const body = { startedAt: '2026-12-02T08:00:00Z', endedAt: '2026-12-02T09:00:00Z' };
    expect((await log('johan', ticket, body)).status).toBe(403);
    expect((await send('johan', 'GET', `/tickets/${ticket.reference}/time`)).status).toBe(403);
    expect((await log('anika', ticket, { startedAt: '2026-12-02T08:00:00Z' })).status).toBe(400);
  });

  it('lets people change and remove only their own time, and a super admin anyone’s', async () => {
    const entries = await ok<TimeEntryView[]>(
      await send('anika', 'GET', `/tickets/${ticket.reference}/time`),
    );
    // Both started at 08:00, so find each by who logged it.
    expect(entries.map((e) => e.user.displayName).sort()).toEqual([
      'Anika van der Merwe',
      'Thabo Nkosi',
    ]);
    const mine = entries.find((e) => e.user.displayName === 'Anika van der Merwe')!;
    const thabos = entries.find((e) => e.user.displayName === 'Thabo Nkosi')!;
    const path = (e: TimeEntryView) => `/tickets/${ticket.reference}/time/${e.id}`;
    expect((await send('anika', 'PATCH', path(thabos), { billable: false })).status).toBe(403);
    const changed = await ok<TimeEntryView>(
      await send('anika', 'PATCH', path(mine), { endedAt: '2026-12-01T09:00:00+02:00' }),
    );
    expect(changed.durationMinutes).toBe(60);
    expect(
      (await send('anika', 'PATCH', path(mine), { endedAt: '2026-12-01T07:00:00+02:00' })).status,
    ).toBe(400);
    expect((await send('admin', 'PATCH', path(thabos), { billable: false })).status).toBe(200);
    expect((await send('anika', 'DELETE', path(thabos))).status).toBe(403);
    expect((await send('thabo', 'DELETE', path(thabos))).status).toBe(204);
  });

  it('keeps every change to time in the ticket history', async () => {
    const history = await ok<TicketChange[]>(
      await send('lerato', 'GET', `/tickets/${ticket.reference}/history`),
    );
    const time = history.filter((h) => h.change === 'time');
    expect(time.map((h) => [h.actor?.displayName, h.from === null, h.to === null])).toEqual([
      ['Anika van der Merwe', true, false], // logged
      ['Thabo Nkosi', true, false], // logged
      ['Anika van der Merwe', false, false], // changed
      ['Ada Admin', false, false], // changed by the admin
      ['Thabo Nkosi', false, true], // removed
    ]);
    expect(time[2]!.from).toMatchObject({ minutes: 91 });
    expect(time[2]!.to).toMatchObject({ minutes: 60 });
  });

  it('refuses impossible times in the database too', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO time_entries (organisation_id, work_item_id, user_id, started_at, ended_at)
         VALUES ($1, $2, $3, '2026-12-01T10:00Z', '2026-12-01T09:00Z')`,
        [ORG, ticket.id, users.get('anika')],
      ),
    ).rejects.toThrow(/time_entries_end_after_start/);
  });

  describe('time logged with a reply or note', () => {
    const messages = (t: TicketView) => `/tickets/${t.reference}/messages`;
    const post = (who: string, body: Record<string, unknown>) =>
      send(who, 'POST', messages(other), body);
    const slot = {
      startedAt: '2026-11-02T08:00:00+02:00',
      endedAt: '2026-11-02T08:30:00+02:00',
      onSite: true,
    };

    it('saves the note and its time together, with the note as the context', async () => {
      const res = await post('anika', { kind: 'note', body: 'Replaced the toner', time: slot });
      expect(res.status, await res.clone().text()).toBe(201);
      const entries = await ok<TimeEntryView[]>(
        await send('anika', 'GET', `/tickets/${other.reference}/time`),
      );
      const mine = entries.filter((e) => e.startedAt.startsWith('2026-11-02'));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({
        durationMinutes: 30,
        onSite: true,
        context: 'Replaced the toner',
      });
    });

    it("reports where the person's latest ended time finished, on any ticket", async () => {
      const last = await ok<{ endedAt: string | null }>(
        await send('anika', 'GET', `/tickets/${ticket.reference}/time/last-end`),
      );
      // Her latest entry so far ended on 1 December 2026, on the first ticket.
      expect(last.endedAt).toMatch(/^2026-12-01T/);
    });

    it('checks time without saving it, naming the entry it clashes with', async () => {
      const clear = await ok<{ ok: boolean }>(
        await send('anika', 'POST', `/tickets/${other.reference}/time/check`, {
          startedAt: '2026-11-02T09:00:00+02:00',
          endedAt: '2026-11-02T09:30:00+02:00',
        }),
      );
      expect(clear.ok).toBe(true);
      const clash = await ok<{ ok: boolean; clash?: { reference: string } }>(
        await send('anika', 'POST', `/tickets/${ticket.reference}/time/check`, {
          startedAt: '2026-11-02T08:15:00+02:00',
          endedAt: '2026-11-02T08:45:00+02:00',
        }),
      );
      expect(clash).toMatchObject({ ok: false, clash: { reference: other.reference } });
      const bad = await ok<{ ok: boolean; reason: string }>(
        await send('anika', 'POST', `/tickets/${ticket.reference}/time/check`, {
          startedAt: '2026-11-02T09:00:00+02:00',
          endedAt: '2026-11-02T08:00:00+02:00',
        }),
      );
      expect(bad.ok).toBe(false);
      const entries = await ok<TimeEntryView[]>(
        await send('anika', 'GET', `/tickets/${ticket.reference}/time`),
      );
      expect(entries.some((e) => e.startedAt.startsWith('2026-11-02'))).toBe(false);
    });

    it('sends nothing when the time clashes: no message, no entry', async () => {
      const before = await ok<unknown[]>(await send('anika', 'GET', messages(ticket)));
      const res = await send('anika', 'POST', messages(ticket), {
        kind: 'reply',
        body: 'On it',
        time: { startedAt: '2026-11-02T08:10:00+02:00', endedAt: '2026-11-02T08:20:00+02:00' },
      });
      expect(res.status).toBe(409);
      expect(await ok<unknown[]>(await send('anika', 'GET', messages(ticket)))).toHaveLength(
        before.length,
      );
      const { rows } = await db.pool.query(
        "SELECT 1 FROM time_entries WHERE work_item_id = $1 AND started_at >= '2026-11-01' AND started_at < '2026-12-01'",
        [ticket.id],
      );
      expect(rows).toHaveLength(0);
    });

    it('keeps the status rule: a public reply with time still sets Awaiting reply', async () => {
      const res = await post('anika', {
        kind: 'reply',
        body: 'Fixed, please check',
        time: { startedAt: '2026-11-02T10:00:00+02:00', endedAt: '2026-11-02T10:20:00+02:00' },
      });
      expect(res.status).toBe(201);
      const t = await ok<TicketView>(await send('anika', 'GET', `/tickets/${other.reference}`));
      expect(t.status).toBe('pending');
    });

    it('needs words with the time, and a colleague cannot log time on your behalf', async () => {
      const noWords = await send('anika', 'POST', messages(other), {
        kind: 'note',
        body: '  ',
        time: { startedAt: '2026-11-03T10:00:00+02:00', endedAt: '2026-11-03T10:20:00+02:00' },
      });
      expect(noWords.status).toBe(400);
      // Time belongs to the signed-in person: Thabo's time never lands on Anika's name.
      const res = await send('thabo', 'POST', messages(other), {
        kind: 'note',
        body: 'Looked at it too',
        time: { startedAt: '2026-11-03T10:00:00+02:00', endedAt: '2026-11-03T10:20:00+02:00' },
      });
      expect(res.status).toBe(201);
      const { rows } = await db.pool.query(
        "SELECT user_id FROM time_entries WHERE started_at = '2026-11-03T08:00:00Z'",
      );
      expect(rows.map((r) => r.user_id)).toEqual([users.get('thabo')]);
    });
  });
});
