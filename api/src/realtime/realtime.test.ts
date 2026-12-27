import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  NotificationList,
  PoolCount,
  PushStatus,
  RealtimePresence,
  TicketView,
} from '@supportmain/shared';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { BACKGROUND_HEADER } from '../auth/session.guard';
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
import { isPushEndpoint } from './push.service';

describe('push addresses', () => {
  it('accepts only the browsers’ own push services over https', () => {
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true);
    expect(isPushEndpoint('http://fcm.googleapis.com/x')).toBe(false);
    expect(isPushEndpoint('https://evil.example.com/fcm.googleapis.com')).toBe(false);
    expect(isPushEndpoint('https://169.254.169.254/latest')).toBe(false);
    expect(isPushEndpoint('nonsense')).toBe(false);
  });
});

describe.skipIf(!testDatabaseUrl)('live updates and notifications', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  const sockets: Socket[] = [];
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

  async function send(who: string, method: string, path: string, body?: unknown, headers = {}) {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: await as(who),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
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

  const notifications = async (who: string) =>
    ok<NotificationList>(await send(who, 'GET', '/notifications'));

  async function connect(who: string | null): Promise<Socket> {
    const socket = io(base, {
      path: '/socket.io',
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: who ? { cookie: await as(who) } : {},
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', (e) => reject(e));
    });
    return socket;
  }

  const open = (socket: Socket, id: string) =>
    new Promise<RealtimePresence[]>((resolve) => socket.emit('ticket:open', id, resolve));

  const next = <T>(socket: Socket, event: string, ms = 3000) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${event}`)), ms);
      socket.once(event, (data: T) => {
        clearTimeout(timer);
        resolve(data);
      });
    });

  const lastSeen = async (who: string) =>
    (
      await db.pool.query<{ t: Date }>(
        `SELECT last_seen_at AS t FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [users.get(who)],
      )
    ).rows[0]!.t.getTime();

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
    for (const s of sockets) s.close();
    await app?.close();
    await db.drop();
  });

  const create = async (who: string, body: Record<string, unknown> = {}) =>
    ok<TicketView>(
      await send(who, 'POST', '/tickets', {
        subject: 'Printer is jammed',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
        ...body,
      }),
    );

  it('refuses a socket without a signed-in session', async () => {
    await expect(connect(null)).rejects.toThrow();
    const bad = io(base, {
      path: '/socket.io',
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie: `${SESSION_COOKIE}=${ORG}.${'a'.repeat(43)}` },
    });
    sockets.push(bad);
    await expect(
      new Promise((resolve, reject) => {
        bad.once('connect', () => resolve(true));
        bad.once('connect_error', reject);
      }),
    ).rejects.toBeTruthy();
  });

  it('shows who else has a ticket open, and who is replying', async () => {
    const ticket = await create('anika');
    const a = await connect('anika');
    const t = await connect('thabo');
    expect(await open(a, ticket.id)).toEqual([
      { userId: users.get('anika'), name: 'Anika van der Merwe', replying: false },
    ]);
    const seen = next<{ viewers: RealtimePresence[] }>(a, 'ticket:presence');
    const both = await open(t, ticket.id);
    expect(both.map((v) => v.name).sort()).toEqual(['Anika van der Merwe', 'Thabo Nkosi']);
    expect((await seen).viewers).toHaveLength(2);

    const typing = next<{ viewers: RealtimePresence[] }>(a, 'ticket:presence');
    t.emit('ticket:replying', ticket.id, true);
    const update = await typing;
    expect(update.viewers.find((v) => v.name === 'Thabo Nkosi')?.replying).toBe(true);

    const left = next<{ viewers: RealtimePresence[] }>(a, 'ticket:presence');
    t.emit('ticket:close', ticket.id);
    expect((await left).viewers.map((v) => v.name)).toEqual(['Anika van der Merwe']);

    // Closing the tab (disconnect) also removes them.
    await open(t, ticket.id);
    const gone = next<{ viewers: RealtimePresence[] }>(a, 'ticket:presence');
    t.close();
    expect((await gone).viewers.map((v) => v.name)).toEqual(['Anika van der Merwe']);
    a.close();
  });

  it('refuses a socket opened from another site', async () => {
    const bad = io(base, {
      path: '/socket.io',
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie: await as('anika'), origin: 'https://portal.example.com' },
    });
    sockets.push(bad);
    await expect(
      new Promise((resolve, reject) => {
        bad.once('connect', () => resolve(true));
        bad.once('connect_error', reject);
      }),
    ).rejects.toBeTruthy();
  });

  it('leaves no ghost viewer when a ticket is closed straight after opening', async () => {
    const ticket = await create('anika');
    const a = await connect('anika');
    const t = await connect('thabo');
    await open(a, ticket.id);
    t.emit('ticket:open', ticket.id);
    t.emit('ticket:close', ticket.id);
    await new Promise((r) => setTimeout(r, 500));
    const seen = await open(a, ticket.id);
    expect(seen.map((v) => v.name)).toEqual(['Anika van der Merwe']);
    a.close();
    t.close();
  });

  it('shows nothing for a ticket that does not exist', async () => {
    const a = await connect('anika');
    expect(await open(a, '00000000-0000-4000-8000-000000000000')).toEqual([]);
    a.close();
  });

  it('tells connected people when tickets change', async () => {
    const ticket = await create('anika');
    const t = await connect('thabo');
    const changed = next<unknown>(t, 'tickets:changed');
    await ok(await send('anika', 'PATCH', `/tickets/${ticket.reference}`, { priority: 'high' }));
    await changed;
    t.close();
  });

  it('notifies the person a ticket is given to, and not the person who did it', async () => {
    const t = await connect('thabo');
    const live = next<unknown>(t, 'notification:new');
    const ticket = await create('anika');
    await ok(
      await send('sipho', 'POST', `/tickets/${ticket.reference}/assign`, {
        assigneeUserId: users.get('thabo'),
      }),
    );
    await live;
    const list = await notifications('thabo');
    expect(list.unread).toBe(1);
    expect(list.items[0]).toMatchObject({
      kind: 'assigned',
      ticketReference: ticket.reference,
      read: false,
    });
    expect((await notifications('anika')).items).toEqual([]);

    // Giving yourself a ticket tells no one.
    const own = await create('anika', { assigneeUserId: users.get('anika') });
    expect(own.assignee?.id).toBe(users.get('anika'));
    expect((await notifications('anika')).items).toEqual([]);
    t.close();
  });

  it('notifies the assignee of a colleague’s reply and the team of an escalation', async () => {
    const ticket = await create('anika');
    await ok(
      await send('sipho', 'POST', `/tickets/${ticket.reference}/assign`, {
        assigneeUserId: users.get('thabo'),
      }),
    );
    const before = (await notifications('thabo')).items.length;
    const form = new FormData();
    form.set('kind', 'reply');
    form.set('body', 'Have you tried turning it off and on?');
    form.set('resolution', 'false');
    const reply = await fetch(`${base}/tickets/${ticket.reference}/messages`, {
      method: 'POST',
      headers: { cookie: await as('anika') },
      body: form,
    });
    expect(reply.status, await reply.clone().text()).toBeLessThan(300);
    const thabo = await notifications('thabo');
    expect(thabo.items.length).toBe(before + 1);
    expect(thabo.items[0]).toMatchObject({ kind: 'reply', ticketReference: ticket.reference });
    // Your own reply on your own ticket tells no one.
    expect((await notifications('anika')).items.filter((n) => n.kind === 'reply')).toEqual([]);

    const sipho = (await notifications('sipho')).items.length;
    await ok(
      await send('thabo', 'POST', `/tickets/${ticket.reference}/escalate`, {
        note: 'Out of my depth',
      }),
    );
    const after = await notifications('sipho');
    expect(after.items.length).toBe(sipho + 1);
    expect(after.items[0]).toMatchObject({ kind: 'escalated', ticketReference: ticket.reference });
    // The person who escalated is not told about their own action.
    expect((await notifications('thabo')).items.some((n) => n.kind === 'escalated')).toBe(false);
  });

  it('lets people read and mark only their own notifications', async () => {
    const mine = await notifications('thabo');
    const id = mine.items[0]!.id;
    expect((await send('anika', 'POST', `/notifications/${id}/read`)).status).toBe(404);
    expect((await notifications('thabo')).items.find((n) => n.id === id)?.read).toBe(false);
    expect((await send('thabo', 'POST', `/notifications/${id}/read`)).status).toBe(204);
    expect((await notifications('thabo')).items.find((n) => n.id === id)?.read).toBe(true);
    expect((await send('thabo', 'POST', '/notifications/read-all')).status).toBe(204);
    expect((await notifications('thabo')).unread).toBe(0);
    expect((await send('thabo', 'POST', '/notifications/nonsense/read')).status).toBe(400);
  });

  it('needs a signed-in session for notifications', async () => {
    expect((await fetch(`${base}/notifications`)).status).toBe(401);
    expect((await fetch(`${base}/tickets/pool-count`)).status).toBe(401);
  });

  it('keeps push off until it is set up, and refuses odd addresses', async () => {
    expect(await ok<PushStatus>(await send('anika', 'GET', '/notifications/push'))).toEqual({
      enabled: false,
      publicKey: null,
    });
    const sub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: { p256dh: 'p', auth: 'a' },
    };
    expect((await send('anika', 'POST', '/notifications/push/subscribe', sub)).status).toBe(400);
  });

  it('lets coordinators and managers find a person by name, with their team', async () => {
    const people = await ok<{ id: string; displayName: string; teamId: string }[]>(
      await send('sipho', 'GET', '/assignable-people'),
    );
    const anika = people.find((p) => p.displayName === 'Anika van der Merwe');
    expect(anika?.teamId).toBe(nodes.get('Service Desk'));
    // Team leads count as part of their team; higher tiers are not offered.
    expect(people.some((p) => p.displayName === 'Thabo Nkosi')).toBe(true);
    expect(people.some((p) => p.displayName === 'Ada Admin')).toBe(false);
    expect(people.some((p) => p.displayName === 'Lerato Mokoena')).toBe(false);
    // A super admin can give a ticket to anyone, managers included.
    const all = await ok<{ displayName: string; teamId: string | null; title?: string }[]>(
      await send('admin', 'GET', '/assignable-people'),
    );
    // A manager brings their place on the organogram (the Support department).
    expect(all.find((p) => p.displayName === 'Lerato Mokoena')).toMatchObject({
      teamId: nodes.get('Support'),
      title: 'Manager',
    });
    expect(all.some((p) => p.displayName === 'Anika van der Merwe')).toBe(true);
    // A manager reaches the team leads under them, not other managers or admins.
    const manager = await ok<{ displayName: string }[]>(
      await send('lerato', 'GET', '/assignable-people'),
    );
    expect(manager.some((p) => p.displayName === 'Thabo Nkosi')).toBe(true);
    expect(manager.some((p) => p.displayName === 'Ada Admin')).toBe(false);
    // Coordinators also reach C-level, with or without a team for them to sit in; managers don't.
    await db.pool.query(
      `INSERT INTO role_grants (organisation_id, user_id, role, node_id)
       SELECT organisation_id, id, 'c_level', NULL FROM users WHERE id = $1`,
      [users.get('priya')],
    );
    const names = async (who: string) =>
      (
        await ok<{ displayName: string; teamId: string | null }[]>(
          await send(who, 'GET', '/assignable-people'),
        )
      ).filter((p) => p.displayName.startsWith('Priya'));
    expect(await names('sipho')).toHaveLength(1);
    const made = await create('sipho', { teamNodeId: null, assigneeUserId: users.get('priya') });
    expect(made.assignee?.id).toBe(users.get('priya'));
    const teamed = await create('sipho', { assigneeUserId: users.get('priya') });
    expect(teamed.assignee?.id).toBe(users.get('priya'));
    expect(await names('lerato')).toHaveLength(0);
    // A team lead can't: not C-level, and not another team's member through no team.
    for (const id of [users.get('priya'), users.get('zanele')]) {
      const refused = await send('thabo', 'POST', '/tickets', {
        subject: 'Printer is jammed',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: null,
        assigneeUserId: id,
      });
      expect(refused.status).toBe(403);
    }
    await db.pool.query("DELETE FROM role_grants WHERE user_id = $1 AND role = 'c_level'", [
      users.get('priya'),
    ]);
    // Agents and team leads use the team's own list instead.
    expect((await send('anika', 'GET', '/assignable-people')).status).toBe(403);
    expect((await send('thabo', 'GET', '/assignable-people')).status).toBe(403);
  });

  it('counts the open tickets in the Unassigned pool for people who assign', async () => {
    await create('anika', { teamNodeId: null });
    const count = await ok<PoolCount>(await send('sipho', 'GET', '/tickets/pool-count'));
    expect(count.count).toBeGreaterThanOrEqual(1);
    // An ordinary agent doesn't assign tickets.
    expect((await send('anika', 'GET', '/tickets/pool-count')).status).toBe(403);
  });

  it('never counts sockets or background refreshes as activity', async () => {
    const ticket = await create('johan', { teamNodeId: nodes.get('Field Services') });
    await as('priya');
    const start = await lastSeen('priya');
    await new Promise((r) => setTimeout(r, 1100));
    const p = await connect('priya');
    await open(p, ticket.id);
    p.emit('ticket:replying', ticket.id, true);
    await ok(
      await send('priya', 'GET', `/tickets/${ticket.reference}`, undefined, {
        [BACKGROUND_HEADER]: '1',
      }),
    );
    expect(await lastSeen('priya')).toBe(start);
    // An ordinary request (the person doing something) does count.
    await ok(await send('priya', 'GET', `/tickets/${ticket.reference}`));
    expect(await lastSeen('priya')).toBeGreaterThan(start);
    p.close();
  });

  it('closes the socket when the session ends', async () => {
    const s = await connect('zanele');
    const ended = next<unknown>(s, 'session:ended');
    const closed = new Promise<void>((resolve) => s.once('disconnect', () => resolve()));
    await db.pool.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1`, [
      users.get('zanele'),
    ]);
    // The next thing the page sends finds the session gone.
    s.emit('ticket:replying', '00000000-0000-4000-8000-000000000000', true);
    await ended;
    await closed;
  });
});
