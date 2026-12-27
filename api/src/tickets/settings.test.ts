import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  BulkAssignResult,
  CannedResponseView,
  TicketTypeAdminList,
  TicketView,
} from '@supportmain/shared';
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

describe.skipIf(!testDatabaseUrl)('ticket types, canned responses and bulk assign', () => {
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

  describe('ticket type settings', () => {
    it('is for super admins only', async () => {
      expect((await send('lerato', 'GET', '/admin/ticket-types')).status).toBe(403);
      expect((await send('anika', 'POST', '/admin/ticket-types', { name: 'X' })).status).toBe(403);
      expect((await send('admin', 'GET', '/admin/ticket-types')).status).toBe(200);
    });

    it('adds, renames, retires, restores and reorders types', async () => {
      const list = await ok<TicketTypeAdminList>(await send('admin', 'GET', '/admin/ticket-types'));
      expect(list.types.map((t) => t.name)).toEqual([
        'Question',
        'Service request',
        'Fault',
        'Project',
      ]);
      // Project is built in: it can't be renamed, retired or added again.
      const project = list.types.find((t) => t.name === 'Project')!;
      expect(project.builtIn).toBe(true);
      expect(
        (await send('admin', 'PATCH', `/admin/ticket-types/${project.id}`, { name: 'Jobs' }))
          .status,
      ).toBe(400);
      expect(
        (await send('admin', 'PATCH', `/admin/ticket-types/${project.id}`, { retired: true }))
          .status,
      ).toBe(400);
      expect((await send('admin', 'POST', '/admin/ticket-types', { name: 'project' })).status).toBe(
        409,
      );
      expect(list.suggestions).toEqual(['Incident', 'Problem', 'Change']);

      const added = await ok<TicketTypeAdminList>(
        await send('admin', 'POST', '/admin/ticket-types', { name: 'Incident' }),
      );
      expect(added.types.map((t) => t.name)).toEqual([
        'Question',
        'Service request',
        'Fault',
        'Project',
        'Incident',
      ]);
      expect(added.suggestions).toEqual(['Problem', 'Change']);
      // Names are unique, whatever the capitals.
      expect(
        (await send('admin', 'POST', '/admin/ticket-types', { name: 'incident' })).status,
      ).toBe(409);

      const incident = added.types.find((t) => t.name === 'Incident')!;
      const renamed = await ok<TicketTypeAdminList>(
        await send('admin', 'PATCH', `/admin/ticket-types/${incident.id}`, {
          name: 'Major incident',
        }),
      );
      expect(renamed.types.some((t) => t.name === 'Major incident')).toBe(true);
      expect(
        (await send('admin', 'PATCH', `/admin/ticket-types/${incident.id}`, { name: 'Fault' }))
          .status,
      ).toBe(409);

      // A retired type is no longer offered, but stays on its tickets.
      const used = await create('anika', {
        teamNodeId: nodes.get('Service Desk'),
        typeId: incident.id,
      });
      const retired = await ok<TicketTypeAdminList>(
        await send('admin', 'PATCH', `/admin/ticket-types/${incident.id}`, { retired: true }),
      );
      expect(retired.types.at(-1)).toMatchObject({ retired: true, tickets: 1 });
      const offered = await ok<{ name: string }[]>(await send('anika', 'GET', '/ticket-types'));
      expect(offered.map((t) => t.name)).toEqual(['Question', 'Service request', 'Fault']);
      // Another ticket can't be given the retired type; the one that has it can keep it.
      const other = await create('anika', { teamNodeId: nodes.get('Service Desk') });
      expect(
        (await send('anika', 'PATCH', `/tickets/${other.reference}`, { typeId: incident.id }))
          .status,
      ).toBe(400);
      expect(
        (await send('anika', 'PATCH', `/tickets/${used.reference}`, { typeId: incident.id }))
          .status,
      ).toBe(200);

      const restored = await ok<TicketTypeAdminList>(
        await send('admin', 'PATCH', `/admin/ticket-types/${incident.id}`, { retired: false }),
      );
      const ids = restored.types.filter((t) => !t.retired).map((t) => t.id);
      const reordered = await ok<TicketTypeAdminList>(
        await send('admin', 'PUT', '/admin/ticket-types/order', { ids: [...ids].reverse() }),
      );
      expect(reordered.types[0]!.id).toBe(ids.at(-1));
      // The list must be exactly the active types.
      expect(
        (await send('admin', 'PUT', '/admin/ticket-types/order', { ids: ids.slice(1) })).status,
      ).toBe(400);
      const audit = await db.pool.query(
        "SELECT action FROM audit_events WHERE action LIKE 'ticket_type.%'",
      );
      expect(audit.rowCount).toBeGreaterThanOrEqual(5);
    });

    it('brings a retired type back when its name is added again', async () => {
      const added = await ok<TicketTypeAdminList>(
        await send('admin', 'POST', '/admin/ticket-types', { name: 'Problem' }),
      );
      const problem = added.types.find((t) => t.name === 'Problem')!;
      await send('admin', 'PATCH', `/admin/ticket-types/${problem.id}`, { retired: true });
      const again = await ok<TicketTypeAdminList>(
        await send('admin', 'POST', '/admin/ticket-types', { name: 'problem' }),
      );
      expect(again.types.filter((t) => t.name.toLowerCase() === 'problem')).toHaveLength(1);
      expect(again.types.find((t) => t.id === problem.id)!.retired).toBe(false);
    });
  });

  describe('canned responses', () => {
    const body = { title: 'Greeting', body: 'Hi {{customer_name}}, thanks for getting in touch.' };

    it('lets managers and coordinators share responses, and nobody else', async () => {
      expect(
        (await send('anika', 'POST', '/canned-responses', { ...body, shared: true })).status,
      ).toBe(403);
      expect(
        (await send('thabo', 'POST', '/canned-responses', { ...body, shared: true })).status,
      ).toBe(403);
      const shared = await ok<CannedResponseView>(
        await send('lerato', 'POST', '/canned-responses', { ...body, shared: true }),
      );
      expect(shared).toMatchObject({ shared: true, editable: true });
      const seen = await ok<CannedResponseView[]>(await send('anika', 'GET', '/canned-responses'));
      expect(seen.find((r) => r.id === shared.id)).toMatchObject({ shared: true, editable: false });
      expect(
        (await send('anika', 'PATCH', `/canned-responses/${shared.id}`, { ...body, body: 'x' }))
          .status,
      ).toBe(403);
      expect((await send('anika', 'DELETE', `/canned-responses/${shared.id}`)).status).toBe(403);
      // A duplicate title is refused.
      expect(
        (
          await send('sipho', 'POST', '/canned-responses', {
            ...body,
            title: 'greeting',
            shared: true,
          })
        ).status,
      ).toBe(409);
    });

    it('keeps personal responses private to their owner', async () => {
      const mine = await ok<CannedResponseView>(
        await send('anika', 'POST', '/canned-responses', {
          title: 'Mine',
          body: 'Secret sign-off',
        }),
      );
      expect(mine).toMatchObject({ shared: false, editable: true });
      for (const who of ['thabo', 'lerato', 'admin']) {
        const list = await ok<CannedResponseView[]>(await send(who, 'GET', '/canned-responses'));
        expect(list.some((r) => r.id === mine.id)).toBe(false);
        expect(
          (await send(who, 'PATCH', `/canned-responses/${mine.id}`, { title: 'T', body: 'B' }))
            .status,
        ).toBe(404);
        expect((await send(who, 'DELETE', `/canned-responses/${mine.id}`)).status).toBe(404);
      }
      const edited = await ok<CannedResponseView>(
        await send('anika', 'PATCH', `/canned-responses/${mine.id}`, {
          title: 'Mine',
          body: 'Cheers',
        }),
      );
      expect(edited.body).toBe('Cheers');
      expect((await send('anika', 'DELETE', `/canned-responses/${mine.id}`)).status).toBe(204);
    });

    it("never shows one organisation another's responses", async () => {
      const other = (
        await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id")
      ).rows[0].id as string;
      await db.pool.query(
        "INSERT INTO canned_responses (organisation_id, title, body) VALUES ($1, 'Other org', 'Hidden')",
        [other],
      );
      const list = await ok<CannedResponseView[]>(await send('lerato', 'GET', '/canned-responses'));
      expect(list.some((r) => r.title === 'Other org')).toBe(false);
      const rows = await withOrganisation(db.appPool, ORG, (client) =>
        client.query('SELECT 1 FROM canned_responses WHERE organisation_id = $1', [other]),
      );
      expect(rows.rowCount).toBe(0);
    });
  });

  describe('bulk assign', () => {
    const bulk = (who: string, body: unknown) => send(who, 'POST', '/tickets-bulk/assign', body);

    it('assigns what the person may change and skips the rest with a reason', async () => {
      const mine = await create('anika', { teamNodeId: nodes.get('Service Desk') });
      const mine2 = await create('anika', { teamNodeId: nodes.get('Service Desk') });
      const fieldTicket = await create('johan', { teamNodeId: nodes.get('Field Services') });
      const toThabo = { assigneeUserId: users.get('thabo') };
      // An ordinary agent can't hand tickets to others.
      const denied = await ok<BulkAssignResult>(
        await bulk('anika', { tickets: [mine.reference], ...toThabo }),
      );
      expect(denied.changed).toBe(0);
      expect(denied.skipped).toHaveLength(1);
      // The coordinator can for Service Desk tickets, not the Field Services one.
      const result = await ok<BulkAssignResult>(
        await bulk('sipho', {
          tickets: [mine.reference, mine2.reference, fieldTicket.reference, 'NOPE-1'],
          ...toThabo,
        }),
      );
      expect(result.changed).toBe(2);
      expect(result.skipped.map((x) => x.reference).sort()).toEqual(
        [fieldTicket.reference, 'NOPE-1'].sort(),
      );
      const after = await ok<TicketView>(await send('sipho', 'GET', `/tickets/${mine.reference}`));
      expect(after.assignee?.displayName).toBe('Thabo Nkosi');
      const untouched = await ok<TicketView>(
        await send('sipho', 'GET', `/tickets/${fieldTicket.reference}`),
      );
      expect(untouched.assignee).toBeNull();
      const audit = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'tickets.bulk_assigned'",
      );
      expect(audit.rowCount).toBe(2);
    });

    it('refuses an empty or oversized request', async () => {
      expect((await bulk('sipho', { tickets: [], assigneeUserId: null })).status).toBe(400);
      expect((await bulk('sipho', { tickets: ['T-1'] })).status).toBe(400);
      const many = Array.from({ length: 101 }, (_, i) => `T-${i}`);
      expect((await bulk('sipho', { tickets: many, assigneeUserId: null })).status).toBe(400);
    });
  });
});
