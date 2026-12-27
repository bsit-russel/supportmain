import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  MessageView,
  NotificationList,
  TicketChange,
  TicketView,
  WatcherList,
} from '@supportmain/shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

describe.skipIf(!testDatabaseUrl)('watchers and @mentions', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let filesDir: string;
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
      FILES_DIR: filesDir,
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

  const newTicket = (subject: string) =>
    send('anika', 'POST', '/tickets', {
      subject,
      requesterEmail: 'naledi@customer.co.za',
      teamNodeId: nodes.get('Service Desk'),
    }).then((r) => ok<TicketView>(r));

  const bell = async (who: string) =>
    (await ok<NotificationList>(await send(who, 'GET', '/notifications'))).items;
  const bellFor = async (who: string, ref: string) =>
    (await bell(who)).filter((n) => n.ticketReference === ref);
  const watchers = async (who: string, ref: string) =>
    ok<WatcherList>(await send(who, 'GET', `/tickets/${ref}/watchers`));
  const post = (who: string, ref: string, body: unknown) =>
    send(who, 'POST', `/tickets/${ref}/messages`, body);

  beforeAll(async () => {
    db = await createTestDatabase();
    filesDir = await mkdtemp(join(tmpdir(), 'supportmain-files-'));
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
    }
    // Someone with an account but no place or role: they don't work tickets.
    const outsider = await db.pool.query(
      `INSERT INTO users (organisation_id, email, display_name, status)
       VALUES ($1, 'olwethu@example.com', 'Olwethu Outsider', 'active') RETURNING id`,
      [ORG],
    );
    users.set('olwethu', outsider.rows[0].id as string);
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
    await rm(filesDir, { recursive: true, force: true });
  });

  describe('watchers', () => {
    it('lets anyone who can see a ticket watch and stop watching it', async () => {
      const t = await newTicket('Watch me');
      // Johan is in another team: he can see the ticket but not change it.
      const list = await ok<WatcherList>(
        await send('johan', 'POST', `/tickets/${t.reference}/watchers`, {}),
      );
      expect(list).toMatchObject({ watching: true, canStop: true, canManage: false });
      expect(list.watchers.map((w) => w.displayName)).toEqual(['Johan Botha']);
      // Nobody is added automatically: not the creator, not the person who replies.
      await ok(await post('anika', t.reference, { kind: 'reply', body: 'Hello' }));
      expect((await watchers('anika', t.reference)).watchers.map((w) => w.displayName)).toEqual([
        'Johan Botha',
      ]);
      const stopped = await ok<WatcherList>(
        await send('johan', 'DELETE', `/tickets/${t.reference}/watchers/${users.get('johan')}`),
      );
      expect(stopped).toMatchObject({ watching: false, watchers: [] });
    });

    it('lets only people who can change the ticket add or remove others', async () => {
      const t = await newTicket('Add others');
      const addThabo = { userId: users.get('thabo') };
      const denied = await send('johan', 'POST', `/tickets/${t.reference}/watchers`, addThabo);
      expect(denied.status).toBe(403);
      const added = await ok<WatcherList>(
        await send('anika', 'POST', `/tickets/${t.reference}/watchers`, addThabo),
      );
      expect(added).toMatchObject({ canManage: true });
      expect(added.watchers.map((w) => w.displayName)).toEqual(['Thabo Nkosi']);
      const removeDenied = await send(
        'johan',
        'DELETE',
        `/tickets/${t.reference}/watchers/${users.get('thabo')}`,
      );
      expect(removeDenied.status).toBe(403);
      await ok(
        await send('anika', 'DELETE', `/tickets/${t.reference}/watchers/${users.get('thabo')}`),
      );
      expect((await watchers('anika', t.reference)).watchers).toEqual([]);
      // Both are in the ticket's history.
      const history = await ok<TicketChange[]>(
        await send('thabo', 'GET', `/tickets/${t.reference}/history`),
      );
      expect(history.filter((c) => c.change === 'watcher')).toHaveLength(2);
    });

    it('refuses people who do not work tickets, and bad input', async () => {
      const t = await newTicket('Outsiders');
      const res = await send('anika', 'POST', `/tickets/${t.reference}/watchers`, {
        userId: users.get('olwethu'),
      });
      expect(res.status).toBe(400);
      expect(
        (await send('anika', 'POST', `/tickets/${t.reference}/watchers`, { userId: 'nope' }))
          .status,
      ).toBe(400);
      expect((await send('anika', 'DELETE', `/tickets/${t.reference}/watchers/nope`)).status).toBe(
        400,
      );
      expect((await send('anika', 'GET', '/tickets/T-999999/watchers')).status).toBe(404);
    });

    it('makes the assignee follow automatically, and they cannot stop while it is theirs', async () => {
      const t = await newTicket('Assigned');
      await ok(
        await send('thabo', 'POST', `/tickets/${t.reference}/assign`, {
          assigneeUserId: users.get('anika'),
        }),
      );
      const list = await watchers('anika', t.reference);
      expect(list.watchers).toEqual([
        { id: users.get('anika'), displayName: 'Anika van der Merwe', assignee: true },
      ]);
      expect(list).toMatchObject({ watching: true, canStop: false });
      const own = await send(
        'anika',
        'DELETE',
        `/tickets/${t.reference}/watchers/${users.get('anika')}`,
      );
      expect(own.status).toBe(409);
      const byLead = await send(
        'thabo',
        'DELETE',
        `/tickets/${t.reference}/watchers/${users.get('anika')}`,
      );
      expect(byLead.status).toBe(409);
      // Once it is given to someone else she is still listed, and can now stop.
      await ok(
        await send('thabo', 'POST', `/tickets/${t.reference}/assign`, {
          assigneeUserId: users.get('thabo'),
        }),
      );
      const after = await watchers('anika', t.reference);
      expect(after.watchers.map((w) => [w.displayName, w.assignee])).toEqual([
        ['Thabo Nkosi', true],
        ['Anika van der Merwe', false],
      ]);
      expect(after.canStop).toBe(true);
      await ok(
        await send('anika', 'DELETE', `/tickets/${t.reference}/watchers/${users.get('anika')}`),
      );
      expect((await watchers('thabo', t.reference)).watchers.map((w) => w.displayName)).toEqual([
        'Thabo Nkosi',
      ]);
    });

    it('tells watchers and the assignee about replies, notes, status changes and reassignment', async () => {
      const t = await newTicket('Tell everyone');
      await ok(
        await send('thabo', 'POST', `/tickets/${t.reference}/assign`, {
          assigneeUserId: users.get('anika'),
        }),
      );
      await ok(await send('johan', 'POST', `/tickets/${t.reference}/watchers`, {}));
      const ref = t.reference;
      // Thabo replies: the assignee and the watcher each hear once; Thabo hears nothing.
      await ok(await post('thabo', ref, { kind: 'reply', body: 'Looking now' }));
      expect((await bellFor('anika', ref)).filter((n) => n.kind === 'reply')).toHaveLength(1);
      expect((await bellFor('johan', ref)).filter((n) => n.kind === 'reply')).toHaveLength(1);
      expect((await bellFor('thabo', ref)).filter((n) => n.kind === 'reply')).toHaveLength(0);
      // An internal note reaches them too.
      await ok(await post('thabo', ref, { kind: 'note', body: 'Internal thought' }));
      expect((await bellFor('johan', ref)).filter((n) => n.kind === 'note')).toHaveLength(1);
      // A status change.
      await ok(await send('thabo', 'PATCH', `/tickets/${ref}`, { status: 'on_hold' }));
      const status = (await bellFor('johan', ref)).filter((n) => n.kind === 'status');
      expect(status).toHaveLength(1);
      expect(status[0]!.body).toContain('Awaiting reply to On hold');
      // A resolution reply is one "Resolved" notification, not a reply and a status change.
      await ok(await post('thabo', ref, { kind: 'reply', body: 'Fixed', resolution: true }));
      expect((await bellFor('johan', ref)).filter((n) => n.kind === 'resolved')).toHaveLength(1);
      expect((await bellFor('johan', ref)).filter((n) => n.kind === 'reply')).toHaveLength(1);
      // Reassignment: the watcher and the person it came off hear; the new assignee hears
      // "assigned" only.
      await ok(await send('thabo', 'PATCH', `/tickets/${ref}`, { status: 'open' }));
      await ok(
        await send('thabo', 'POST', `/tickets/${ref}/assign`, {
          assigneeUserId: users.get('thabo'),
        }),
      );
      expect((await bellFor('johan', ref)).filter((n) => n.kind === 'reassigned')).toHaveLength(1);
      expect((await bellFor('anika', ref)).filter((n) => n.kind === 'reassigned')).toHaveLength(1);
      expect((await bellFor('thabo', ref)).map((n) => n.kind)).toEqual([]);
    });

    it('tells watchers when a ticket is escalated, and drops watchers who stopped working tickets', async () => {
      const t = await newTicket('Escalate me');
      const ref = t.reference;
      await ok(
        await send('thabo', 'POST', `/tickets/${ref}/assign`, {
          assigneeUserId: users.get('anika'),
        }),
      );
      await ok(await send('johan', 'POST', `/tickets/${ref}/watchers`, {}));
      await ok(await send('anika', 'POST', `/tickets/${ref}/escalate`, { note: 'Beyond me' }));
      // One notification (the escalation also moved a New ticket to In progress).
      expect(await bellFor('johan', ref)).toHaveLength(1);
      // Thabo (team lead) hears of the escalation itself, not twice.
      expect((await bellFor('thabo', ref)).map((n) => n.kind)).toContain('escalated');
      // Johan loses his place: he is no longer listed and hears nothing more.
      const place = (
        await db.pool.query('DELETE FROM memberships WHERE user_id = $1 RETURNING *', [
          users.get('johan'),
        ])
      ).rows[0] as Record<string, unknown>;
      expect((await watchers('anika', ref)).watchers.map((w) => w.displayName)).not.toContain(
        'Johan Botha',
      );
      await ok(await post('thabo', ref, { kind: 'reply', body: 'Back on it' }));
      expect((await bellFor('johan', ref)).filter((n) => n.kind === 'reply')).toHaveLength(0);
      // Put him back for the other tests.
      await db.pool.query(
        'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
        [place.organisation_id, place.user_id, place.node_id],
      );
    });

    it('never shows one organisation another’s watchers or mentions', async () => {
      const t = await newTicket('Isolation');
      await ok(await send('johan', 'POST', `/tickets/${t.reference}/watchers`, {}));
      const other = (
        await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id")
      ).rows[0].id as string;
      for (const table of ['ticket_watchers', 'message_mentions']) {
        const rows = await withOrganisation(db.appPool, other, (client) =>
          client.query(`SELECT 1 FROM ${table}`),
        );
        expect(rows.rowCount).toBe(0);
      }
      const mine = await withOrganisation(db.appPool, ORG, (client) =>
        client.query('SELECT 1 FROM ticket_watchers'),
      );
      expect(mine.rowCount).toBeGreaterThan(0);
    });
  });

  describe('cancelling', () => {
    it('tells the watchers, but not the person who cancelled it', async () => {
      const t = await newTicket('Logged by mistake');
      await ok(await send('johan', 'POST', `/tickets/${t.reference}/watchers`, {}));
      await ok(await send('anika', 'POST', `/tickets/${t.reference}/cancel`));
      const told = await bellFor('johan', t.reference);
      expect(told.map((n) => [n.kind, n.title])).toContainEqual([
        'cancelled',
        `Cancelled: ${t.reference}`,
      ]);
      expect(told.find((n) => n.kind === 'cancelled')?.body).toBe(
        `Anika van der Merwe cancelled ticket ${t.reference}: Logged by mistake`,
      );
      expect((await bellFor('anika', t.reference)).some((n) => n.kind === 'cancelled')).toBe(false);
    });
  });

  describe('giving a ticket to C-level', () => {
    it('lets a coordinator give a ticket to a C-level person, who works every team', async () => {
      const carl = await db.pool.query(
        `INSERT INTO users (organisation_id, email, display_name, status)
         VALUES ($1, 'carl@example.com', 'Carl Chief', 'active') RETURNING id`,
        [ORG],
      );
      users.set('carl', carl.rows[0].id as string);
      await db.pool.query(
        "INSERT INTO role_grants (organisation_id, user_id, role) VALUES ($1, $2, 'c_level')",
        [ORG, users.get('carl')],
      );
      const t = await newTicket('For the chief');
      const give = (who: string, person: string) =>
        send(who, 'POST', `/tickets/${t.reference}/assign`, { assigneeUserId: users.get(person) });
      // An agent can't hand work up to C-level, and can't assign at all.
      expect((await give('anika', 'carl')).status).toBe(403);
      // Someone with no place or role doesn't work the team.
      expect((await give('sipho', 'olwethu')).status).toBe(400);
      // A coordinator can, and C-level isn't refused for having no team.
      const given = await ok<TicketView>(await give('sipho', 'carl'));
      expect(given.assignee?.displayName).toBe('Carl Chief');
    });
  });

  describe('@mentions', () => {
    const note = (who: string, ref: string, body: string, mentions: string[]) =>
      post(who, ref, { kind: 'note', body, mentions });

    it('notifies the mentioned person once, and makes them a watcher', async () => {
      const t = await newTicket('Mention thabo');
      await ok(
        await send('thabo', 'POST', `/tickets/${t.reference}/assign`, {
          assigneeUserId: users.get('anika'),
        }),
      );
      const message = await ok<MessageView>(
        await note('anika', t.reference, 'Can you look, @Thabo Nkosi and @Johan Botha?', [
          users.get('thabo')!,
          users.get('johan')!,
        ]),
      );
      expect(message.mentions.map((m) => m.displayName)).toEqual(['Johan Botha', 'Thabo Nkosi']);
      for (const who of ['thabo', 'johan']) {
        const mine = await bellFor(who, t.reference);
        expect(mine.map((n) => n.kind)).toEqual(['mention']);
        expect((await watchers(who, t.reference)).watching).toBe(true);
      }
      // The messages list carries them too.
      const list = await ok<MessageView[]>(
        await send('thabo', 'GET', `/tickets/${t.reference}/messages`),
      );
      expect(list.at(-1)!.mentions).toHaveLength(2);
    });

    it('ignores names that are not in the note, people who do not work tickets and mentions of yourself', async () => {
      const t = await newTicket('Ignored mentions');
      const message = await ok<MessageView>(
        await note('anika', t.reference, 'Only @Olwethu Outsider and @Anika van der Merwe here', [
          users.get('olwethu')!,
          users.get('anika')!,
          users.get('thabo')!, // not written in the note
        ]),
      );
      expect(message.mentions).toEqual([]);
      expect(await bellFor('thabo', t.reference)).toEqual([]);
      // Mentioning yourself does nothing: no notification and no watching.
      expect(await bellFor('anika', t.reference)).toEqual([]);
      expect((await watchers('anika', t.reference)).watching).toBe(false);
    });

    it('allows mentions in internal notes only', async () => {
      const t = await newTicket('Notes only');
      const res = await post('anika', t.reference, {
        kind: 'reply',
        body: 'Hi @Thabo Nkosi',
        mentions: [users.get('thabo')],
      });
      expect(res.status).toBe(400);
      expect(await bellFor('thabo', t.reference)).toEqual([]);
      const bad = await post('anika', t.reference, { kind: 'note', body: 'x', mentions: ['nope'] });
      expect(bad.status).toBe(400);
    });
  });
});
