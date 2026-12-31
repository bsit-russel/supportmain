import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  MergeTicketsResult,
  MessageView,
  TicketChange,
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
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';

describe.skipIf(!testDatabaseUrl)('merging tickets', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  let serviceType: string;
  let projectType: string;
  let acme: string;
  let other: string;

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function send(who: string, method: string, path: string, body?: unknown) {
    if (!cookies.has(who)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(client, ORG, users.get(who)!, config().session, {}, 'password', true),
      );
      cookies.set(who, `${SESSION_COOKIE}=${value}`);
    }
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: cookies.get(who)!,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

  /** A new service ticket for a customer's contact, in the Service Desk team. */
  async function ticket(subject: string, email: string, company: string | null) {
    const made = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject,
        requesterEmail: email,
        teamNodeId: nodes.get('Service Desk'),
        typeId: serviceType,
      }),
    );
    if (company) {
      await db.pool.query('UPDATE requesters SET company_id = $1 WHERE lower(email) = lower($2)', [
        company,
        email,
      ]);
    }
    return made;
  }

  const idOf = async (reference: string) =>
    (await ok<TicketView>(await send('anika', 'GET', `/tickets/${reference}`))).id;

  const merge = (who: string, tickets: string[], keep: string) =>
    send(who, 'POST', '/tickets-bulk/merge', { tickets, keep });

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
    projectType = (await db.pool.query('SELECT id FROM ticket_types WHERE is_project')).rows[0]
      .id as string;
    serviceType = (await db.pool.query('SELECT id FROM ticket_types WHERE NOT is_project')).rows[0]
      .id as string;
    const company = async (name: string) =>
      (
        await db.pool.query(
          'INSERT INTO companies (organisation_id, name) VALUES ($1, $2) RETURNING id',
          [ORG, name],
        )
      ).rows[0].id as string;
    acme = await company('Acme');
    other = await company('Globex');
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('moves the conversation, time, copied people and followers onto the kept ticket', async () => {
    const a = await ticket('Printer jams', 'pat@acme.test', acme);
    const b = await ticket('Printer still jams', 'sam@acme.test', acme);
    const aId = a.id;
    const bId = b.id;
    await db.pool.query(
      `INSERT INTO messages (organisation_id, work_item_id, kind, author_requester_id, body)
       VALUES ($1, $2, 'reply', (SELECT requester_id FROM work_items WHERE id = $2), 'It jammed again')`,
      [ORG, bId],
    );
    await db.pool.query(
      `INSERT INTO time_entries (organisation_id, work_item_id, user_id, started_at, ended_at)
       VALUES ($1, $2, $3, now() - interval '1 hour', now() - interval '30 minutes')`,
      [ORG, bId, users.get('anika')],
    );
    await db.pool.query(
      `INSERT INTO ticket_watchers (organisation_id, work_item_id, user_id) VALUES ($1, $2, $3)`,
      [ORG, bId, users.get('sipho')],
    );
    await db.pool.query(
      `INSERT INTO ticket_cc (organisation_id, work_item_id, email) VALUES ($1, $2, 'boss@acme.test')`,
      [ORG, bId],
    );

    const result = await ok<MergeTicketsResult>(
      await merge('anika', [a.reference, b.reference], a.reference),
    );
    expect(result).toEqual({ kept: a.reference, merged: [b.reference] });

    const messages = await ok<MessageView[]>(
      await send('anika', 'GET', `/tickets/${a.reference}/messages`),
    );
    const moved = messages.find((m) => m.body === 'It jammed again');
    expect(moved?.mergedFrom).toBe(b.reference);
    expect(
      (
        await db.pool.query('SELECT count(*)::int AS n FROM time_entries WHERE work_item_id = $1', [
          aId,
        ])
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await db.pool.query('SELECT count(*)::int AS n FROM time_entries WHERE work_item_id = $1', [
          bId,
        ])
      ).rows[0].n,
    ).toBe(0);
    const keptWatchers = (
      await db.pool.query('SELECT user_id FROM ticket_watchers WHERE work_item_id = $1', [aId])
    ).rows.map((r) => r.user_id);
    expect(keptWatchers).toContain(users.get('sipho'));
    const cc = (
      await db.pool.query('SELECT email::text AS email FROM ticket_cc WHERE work_item_id = $1', [
        aId,
      ])
    ).rows.map((r) => r.email);
    // The other ticket's copied person and its sender keep getting the kept ticket's mail.
    expect(cc).toEqual(expect.arrayContaining(['boss@acme.test', 'sam@acme.test']));

    const merged = await ok<TicketView>(await send('anika', 'GET', `/tickets/${b.reference}`));
    expect(merged.mergedInto?.reference).toBe(a.reference);
    expect(merged.status).toBe('merged');
    const keptNow = await ok<TicketView>(await send('anika', 'GET', `/tickets/${a.reference}`));
    expect(keptNow.mergedInto).toBeNull();
    expect(keptNow.status).not.toBe('resolved');

    // The merged ticket can no longer be changed, and the kept one's history says so.
    expect(
      (await send('anika', 'PATCH', `/tickets/${b.reference}`, { subject: 'Nope' })).status,
    ).toBe(409);
    const history = await ok<TicketChange[]>(
      await send('admin', 'GET', `/tickets/${a.reference}/history`),
    );
    expect(history.some((h) => h.change === 'merge')).toBe(true);
    const audit = await db.pool.query("SELECT 1 FROM audit_events WHERE action = 'tickets.merged'");
    expect(audit.rowCount).toBe(1);

    // It is final: a merged ticket can't be merged again, nor kept.
    const c = await ticket('Printer, third time', 'pat@acme.test', acme);
    expect((await merge('anika', [b.reference, c.reference], c.reference)).status).toBe(409);
  });

  it('keeps what each person has not seen unread after a merge', async () => {
    const a = await ticket('Scanner offline', 'pat@acme.test', acme);
    const b = await ticket('Scanner still offline', 'sam@acme.test', acme);
    const say = (id: string, body: string) =>
      db.pool.query(
        `INSERT INTO messages (organisation_id, work_item_id, kind, author_requester_id, body)
         SELECT organisation_id, id, 'reply', requester_id, $2 FROM work_items WHERE id = $1`,
        [id, body],
      );
    const seeAll = async (who: string, reference: string) => {
      const all = await ok<MessageView[]>(await send(who, 'GET', `/tickets/${reference}/messages`));
      await send(who, 'POST', `/tickets/${reference}/read`, { messageId: all.at(-1)!.id });
    };
    const unread = async (who: string) =>
      (
        await ok<{ tickets: TicketView[] }>(await send(who, 'GET', '/tickets?search=Scanner'))
      ).tickets.find((x) => x.id === a.id)!.unread;
    await say(b.id, 'Older, on the ticket that goes');
    await say(a.id, 'Newer, on the kept one');
    // Anika has seen only the kept ticket, the admin has seen both.
    await seeAll('anika', a.reference);
    await seeAll('admin', a.reference);
    await seeAll('admin', b.reference);

    await ok(await merge('anika', [a.reference, b.reference], a.reference));
    expect(await unread('anika')).toBe(true);
    expect(await unread('admin')).toBe(false);
  });

  it('merges three tickets and keeps whichever was chosen', async () => {
    const t = [
      await ticket('One', 'lee@acme.test', acme),
      await ticket('Two', 'lee@acme.test', acme),
      await ticket('Three', 'lee@acme.test', acme),
    ];
    const result = await ok<MergeTicketsResult>(
      await merge(
        'anika',
        t.map((x) => x.reference),
        t[1]!.reference,
      ),
    );
    expect(result.kept).toBe(t[1]!.reference);
    expect(result.merged.sort()).toEqual([t[0]!.reference, t[2]!.reference].sort());
    const third = await ok<TicketView>(await send('anika', 'GET', `/tickets/${t[2]!.reference}`));
    expect(third.mergedInto?.reference).toBe(t[1]!.reference);
  });

  it('refuses different customers, project tickets, and one ticket', async () => {
    const a = await ticket('A', 'a@acme.test', acme);
    const g = await ticket('G', 'g@globex.test', other);
    expect((await merge('anika', [a.reference, g.reference], a.reference)).status).toBe(409);
    expect((await merge('anika', [a.reference], a.reference)).status).toBe(400);
    expect((await merge('anika', [a.reference, g.reference], 'not-in-list')).status).toBe(400);
    const project = await ok<TicketView>(
      await send('lerato', 'POST', '/tickets', {
        subject: 'Office move',
        teamNodeId: nodes.get('Service Desk'),
        typeId: projectType,
        companyId: acme,
      }),
    );
    expect((await merge('lerato', [a.reference, project.reference], a.reference)).status).toBe(400);
    // Nothing was merged by the refused attempts.
    const still = await ok<TicketView>(await send('anika', 'GET', `/tickets/${a.reference}`));
    expect(still.mergedInto).toBeNull();
    void idOf;
  });

  it('is all or nothing when one ticket is not the person’s to change', async () => {
    const a = await ticket('Mine', 'x@acme.test', acme);
    const b = await ticket('Theirs', 'x@acme.test', acme);
    // johan is outside the Service Desk team, so he may not change either ticket.
    expect((await merge('johan', [a.reference, b.reference], a.reference)).status).toBe(403);
    const after = await ok<TicketView>(await send('anika', 'GET', `/tickets/${b.reference}`));
    expect(after.mergedInto).toBeNull();
    expect(after.status).not.toBe('resolved');
  });

  it('keeps the kept ticket’s own status, and names the ticket that stops a merge', async () => {
    const a = await ticket('Waiting', 'w@acme.test', acme);
    const b = await ticket('New message', 'w@acme.test', acme);
    await db.pool.query("UPDATE work_items SET status = 'pending' WHERE id = $1", [a.id]);
    const refused = await merge('johan', [a.reference, b.reference], a.reference);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(a.reference);
    await ok(await merge('anika', [a.reference, b.reference], a.reference));
    const kept = await ok<TicketView>(await send('anika', 'GET', `/tickets/${a.reference}`));
    expect(kept.status).toBe('pending');
  });

  it('refuses a closed ticket as the one to keep, and cancelled tickets', async () => {
    const a = await ticket('Closed one', 'y@acme.test', acme);
    const b = await ticket('Open one', 'y@acme.test', acme);
    await db.pool.query(
      "UPDATE work_items SET status = 'resolved', closed_at = now() WHERE id = $1",
      [a.id],
    );
    expect((await merge('anika', [a.reference, b.reference], a.reference)).status).toBe(409);
    await ok(await send('anika', 'POST', `/tickets/${b.reference}/cancel`));
    expect(
      (await merge('anika', [a.reference, b.reference], a.reference)).status,
    ).toBeGreaterThanOrEqual(409);
  });

  it('scrubs tickets merged into one that is later cancelled, and leaves them Merged', async () => {
    const a = await ticket('Old one', 'q@acme.test', acme);
    const b = await ticket('Kept one', 'q@acme.test', acme);
    await ok(await merge('anika', [a.reference, b.reference], b.reference));
    const before = await db.pool.query('SELECT requester_id FROM work_items WHERE id = $1', [a.id]);
    expect(before.rows[0].requester_id).not.toBeNull();
    await ok(await send('anika', 'POST', `/tickets/${b.reference}/cancel`));
    const after = await db.pool.query('SELECT requester_id, status FROM work_items WHERE id = $1', [
      a.id,
    ]);
    expect(after.rows[0].requester_id).toBeNull();
    expect(after.rows[0].status).toBe('merged');
  });
});
