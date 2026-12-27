import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TicketListPrefs, TicketPage, TicketView } from '@supportmain/shared';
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

describe.skipIf(!testDatabaseUrl)('ticket list display options', () => {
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

  describe('saved display options', () => {
    it('start from defaults and are kept on the person, not shared', async () => {
      const first = await ok<TicketListPrefs>(
        await send('lerato', 'GET', '/ticket-list-preferences'),
      );
      expect(first.layout).toBe('card');
      expect(first.columns.length).toBeLessThanOrEqual(13);

      const mine = {
        ...first,
        layout: 'table',
        wrap: true,
        vipFirst: true,
        columns: ['subject', 'reference', 'contact', 'status', 'team'],
      };
      await ok(await send('lerato', 'PUT', '/ticket-list-preferences', mine));
      const again = await ok<TicketListPrefs>(
        await send('lerato', 'GET', '/ticket-list-preferences'),
      );
      expect(again).toMatchObject({ layout: 'table', wrap: true, vipFirst: true });
      expect(again.columns).toEqual(['subject', 'reference', 'contact', 'status', 'team']);

      const other = await ok<TicketListPrefs>(
        await send('anika', 'GET', '/ticket-list-preferences'),
      );
      expect(other.layout).toBe('card');
    });

    it('rejects too many columns, duplicates and unknown values', async () => {
      const base = await ok<TicketListPrefs>(
        await send('lerato', 'GET', '/ticket-list-preferences'),
      );
      const all = [
        'reference',
        'contact',
        'subject',
        'status',
        'priority',
        'type',
        'channel',
        'team',
        'assignee',
        'company',
        'tags',
        'due',
        'scheduled',
        'created',
        'updated',
        'closed',
      ];
      for (const bad of [
        { ...base, columns: all },
        // Contact and Subject can't be left out.
        { ...base, columns: ['status', 'team'] },
        { ...base, columns: ['contact', 'subject', 'status'] },
        { ...base, columns: ['contact', 'status'] },
        { ...base, columns: ['status', 'status'] },
        { ...base, columns: ['password'] },
        { ...base, layout: 'grid' },
        { ...base, sortColumn: 'w.id; DROP TABLE users' },
        { ...base, extra: 1 },
      ]) {
        expect((await send('lerato', 'PUT', '/ticket-list-preferences', bad)).status).toBe(400);
      }
      expect(
        (
          await send('lerato', 'PUT', '/ticket-list-preferences', {
            ...base,
            columns: all.slice(0, 15),
          })
        ).status,
      ).toBe(200);
    });

    it("keeps each organisation's display options to itself", async () => {
      const other = (
        await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id")
      ).rows[0].id as string;
      const user = (
        await db.pool.query(
          "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, 'b@example.com', 'B') RETURNING id",
          [other],
        )
      ).rows[0].id as string;
      await db.pool.query(
        `INSERT INTO ticket_list_preferences (organisation_id, user_id, prefs)
         VALUES ($1, $2, '{"layout":"inbox"}')`,
        [other, user],
      );
      await withOrganisation(db.appPool, ORG, async (client) => {
        const { rows } = await client.query(
          'SELECT 1 FROM ticket_list_preferences WHERE user_id = $1',
          [user],
        );
        expect(rows).toEqual([]);
        await client.query('SAVEPOINT s');
        await expect(
          client.query(
            `INSERT INTO ticket_list_preferences (organisation_id, user_id, prefs)
             VALUES ($1, $2, '{}')`,
            [other, user],
          ),
        ).rejects.toThrow(/row-level security/);
        await client.query('ROLLBACK TO SAVEPOINT s');
        const update = await client.query(
          `UPDATE ticket_list_preferences SET prefs = '{}' WHERE user_id = $1`,
          [user],
        );
        expect(update.rowCount).toBe(0);
      });
    });

    it('adds Contact and Subject to settings saved before they were columns', async () => {
      await db.pool.query(
        `INSERT INTO ticket_list_preferences (organisation_id, user_id, prefs)
         VALUES ($1, $2, $3)
         ON CONFLICT (organisation_id, user_id) DO UPDATE SET prefs = $3`,
        [ORG, users.get('anika'), JSON.stringify({ layout: 'table', columns: ['status', 'team'] })],
      );
      const got = await ok<TicketListPrefs>(await send('anika', 'GET', '/ticket-list-preferences'));
      expect(got.layout).toBe('table');
      expect(got.columns).toEqual(['reference', 'contact', 'subject', 'status', 'team']);
    });

    it('keeps column widths and rejects silly ones', async () => {
      const base = await ok<TicketListPrefs>(
        await send('lerato', 'GET', '/ticket-list-preferences'),
      );
      const widths = { contact: 220, team: 180, list_status: 200 };
      await ok(await send('lerato', 'PUT', '/ticket-list-preferences', { ...base, widths }));
      expect(
        (await ok<TicketListPrefs>(await send('lerato', 'GET', '/ticket-list-preferences'))).widths,
      ).toEqual(widths);
      for (const bad of [
        { team: 10 },
        { team: 5000 },
        { password: 200 },
        { list_x: 100 },
        { team: 120.5 },
      ]) {
        expect(
          (await send('lerato', 'PUT', '/ticket-list-preferences', { ...base, widths: bad }))
            .status,
        ).toBe(400);
      }
    });

    it('needs a signed-in person', async () => {
      expect((await fetch(`${base}/ticket-list-preferences`)).status).toBe(401);
    });
  });

  describe('sorting by a column and VIP first', () => {
    it('orders by the chosen column both ways, and puts VIP tickets first when asked', async () => {
      await db.pool.query(
        `INSERT INTO requesters (organisation_id, email, display_name, vip)
         SELECT $1, 'vip@customer.co.za', 'Zed VIP', true
         WHERE NOT EXISTS (SELECT 1 FROM requesters WHERE email = 'vip@customer.co.za')`,
        [ORG],
      );
      await create('admin', { subject: 'Banana', requesterEmail: 'plain@customer.co.za' });
      await create('admin', { subject: 'Apple', requesterEmail: 'vip@customer.co.za' });
      await create('admin', { subject: 'Cherry', requesterEmail: 'plain@customer.co.za' });
      const list = async (qs: string) =>
        (await ok<TicketPage>(await send('admin', 'GET', `/tickets?${qs}`))).tickets.map(
          (t) => t.subject,
        );
      const asc = await list('sortColumn=subject&sortDir=asc');
      expect(asc.indexOf('Apple')).toBeLessThan(asc.indexOf('Banana'));
      expect(asc.indexOf('Banana')).toBeLessThan(asc.indexOf('Cherry'));
      const desc = await list('sortColumn=subject&sortDir=desc');
      expect(desc.indexOf('Cherry')).toBeLessThan(desc.indexOf('Apple'));
      const vip = await list('sortColumn=subject&sortDir=desc&vipFirst=true');
      expect(vip[0]).toBe('Apple');
      expect((await send('admin', 'GET', '/tickets?sortColumn=nope')).status).toBe(400);
    });
  });
});
