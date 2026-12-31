import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  CalendarResponse,
  TicketPage,
  TicketSiteOption,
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
import { TaskRemindersService } from '../personal-tasks/reminders.service';

describe.skipIf(!testDatabaseUrl)('ticket sites and on-site visits', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let reminders: TaskRemindersService;
  const users = new Map<string, string>();
  const cookies = new Map<string, string>();
  let nodeId: string;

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
      body:
        body === undefined
          ? undefined
          : JSON.stringify(await withTicketType(db.pool, method, path, body)),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }

  const company = async (name: string) =>
    (await ok<{ id: string }>(await send('lerato', 'POST', '/customers', { name }))).id;
  const contact = async (companyId: string, email: string) =>
    (
      await ok<{ id: string }>(
        await send('lerato', 'POST', `/customers/${companyId}/contacts`, { email }),
      )
    ).id;
  const site = async (companyId: string, name: string, contactIds: string[]) =>
    (
      await ok<{ id: string }>(
        await send('lerato', 'POST', `/customers/${companyId}/sites`, {
          name,
          address: `${name} street 1`,
          contactIds,
        }),
      )
    ).id;
  const ticket = async (email: string) =>
    ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: `About ${email}`,
        requesterEmail: email,
        teamNodeId: nodeId,
        assigneeUserId: users.get('anika'),
      }),
    );

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    nodeId = (await db.pool.query("SELECT id FROM tree_nodes WHERE name = 'Service Desk'")).rows[0]
      .id;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    reminders = app.get(TaskRemindersService);
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('fills the site in by itself only when the requester has exactly one', async () => {
    const acme = await company('Acme Sites');
    const one = await contact(acme, 'one@acme-sites.co.za');
    const two = await contact(acme, 'two@acme-sites.co.za');
    const none = await contact(acme, 'none@acme-sites.co.za');
    expect(none).toBeTruthy();
    const head = await site(acme, 'Head office', [one, two]);
    const branch = await site(acme, 'Branch', [two]);

    const single = await ticket('one@acme-sites.co.za');
    expect(single.site).toEqual({ id: head, name: 'Head office', address: 'Head office street 1' });
    expect((await ticket('two@acme-sites.co.za')).site).toBeNull();
    expect((await ticket('none@acme-sites.co.za')).site).toBeNull();

    // The options list the requester's sites first.
    const options = await ok<TicketSiteOption[]>(
      await send('anika', 'GET', `/tickets/${single.reference}/sites`),
    );
    expect(options.map((o) => [o.name, o.forRequester])).toEqual([
      ['Head office', true],
      ['Branch', false],
    ]);

    // Change it, clear it, and refuse another customer's site or an archived one.
    const changed = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${single.reference}`, { siteId: branch }),
    );
    expect(changed.site?.name).toBe('Branch');
    const other = await company('Other Sites');
    const outsider = await contact(other, 'x@other-sites.co.za');
    const elsewhere = await site(other, 'Elsewhere', [outsider]);
    expect(
      (await send('anika', 'PATCH', `/tickets/${single.reference}`, { siteId: elsewhere })).status,
    ).toBe(400);
    const list = await ok<TicketPage>(await send('anika', 'GET', `/tickets?site=${branch}`));
    expect(list.tickets.map((t) => t.reference)).toEqual([single.reference]);
    const cleared = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${single.reference}`, { siteId: null }),
    );
    expect(cleared.site).toBeNull();
    // Changing the requester to someone with one site fills it in again.
    await ok(
      await send('anika', 'PATCH', `/tickets/${single.reference}`, {
        requesterEmail: 'none@acme-sites.co.za',
      }),
    );
    const again = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${single.reference}`, {
        requesterEmail: 'one@acme-sites.co.za',
      }),
    );
    expect(again.site?.name).toBe('Head office');
    // Moving the ticket to a requester at another customer drops a site that isn't theirs.
    const moved = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${single.reference}`, {
        requesterEmail: 'x@other-sites.co.za',
      }),
    );
    expect(moved.site?.name).toBe('Elsewhere');
  });

  it('takes a site for a new ticket, offers the customer’s, and keeps none when asked', async () => {
    const co = await company('New Ticket Sites');
    const other = await company('New Ticket Others');
    const who = await contact(co, 'one@new-ticket-sites.co.za');
    const head = await site(co, 'Head', [who]);
    const second = await contact(co, 'two@new-ticket-sites.co.za');
    const branch = await site(co, 'Branch', [second]);
    const foreign = await site(other, 'Foreign', [
      await contact(other, 'x@new-ticket-others.co.za'),
    ]);
    const options = async (query: string) =>
      (
        await ok<TicketSiteOption[]>(await send('anika', 'GET', `/customers/site-options?${query}`))
      ).map((o) => [o.name, o.forRequester]);
    expect(await options('email=one@new-ticket-sites.co.za')).toEqual([
      ['Head', true],
      ['Branch', false],
    ]);
    expect(await options(`company=${co}`)).toEqual([
      ['Branch', false],
      ['Head', false],
    ]);
    expect(await options('email=nobody@unknown-customer.co.za')).toEqual([]);
    expect((await send('anika', 'GET', '/customers/site-options')).status).toBe(400);
    const make = (siteId?: string | null) =>
      send('anika', 'POST', '/tickets', {
        subject: 'With a site',
        requesterEmail: 'one@new-ticket-sites.co.za',
        teamNodeId: nodeId,
        ...(siteId !== undefined && { siteId }),
      });
    expect((await ok<TicketView>(await make())).site?.id).toBe(head);
    expect((await ok<TicketView>(await make(branch))).site?.id).toBe(branch);
    expect((await ok<TicketView>(await make(null))).site).toBeNull();
    expect((await make(foreign)).status).toBe(400);
  });

  it('shows a booked slot as a visit only with the On-site tick and a site', async () => {
    const co = await company('Visit Co');
    const c = await contact(co, 'v@visit-co.co.za');
    await site(co, 'Plant', [c]);
    const t = await ticket('v@visit-co.co.za');
    const plain = await ticket('nobody@visit-co-unknown.co.za');
    const week = {
      from: '2027-01-04T00:00:00+02:00',
      to: '2027-01-11T00:00:00+02:00',
    };
    const calendar = async () =>
      ok<CalendarResponse>(
        await send('anika', 'GET', `/calendar?${new URLSearchParams(week).toString()}`),
      );
    const start = '2027-01-05T08:00:00.000Z';
    const end = '2027-01-05T10:00:00.000Z';

    // A new booking is remote and reminds 15 minutes before.
    let booked = await ok<TicketView>(
      await send('anika', 'POST', `/tickets/${t.reference}/assign`, { schedule: { start, end } }),
    );
    expect([booked.scheduleOnSite, booked.scheduleRemindMinutes]).toEqual([false, 15]);
    let item = (await calendar()).items.find((i) => i.reference === t.reference && i.why !== 'due');
    expect(item?.visit).toBeNull();

    booked = await ok<TicketView>(
      await send('anika', 'POST', `/tickets/${t.reference}/assign`, {
        schedule: { start, end, onSite: true, remindMinutes: 60 },
      }),
    );
    expect([booked.scheduleOnSite, booked.scheduleRemindMinutes]).toEqual([true, 60]);
    item = (await calendar()).items.find((i) => i.reference === t.reference && i.why !== 'due');
    expect(item?.visit).toEqual({ site: 'Plant', address: 'Plant street 1' });
    expect(item?.kind).toBe('site_visit');

    // Dragging it elsewhere keeps the tick and the reminder.
    booked = await ok<TicketView>(
      await send('anika', 'POST', `/tickets/${t.reference}/assign`, {
        schedule: { start: '2027-01-06T08:00:00.000Z', end: '2027-01-06T10:00:00.000Z' },
      }),
    );
    expect([booked.scheduleOnSite, booked.scheduleRemindMinutes]).toEqual([true, 60]);

    // The tick without a site is a plain teal slot.
    await ok(
      await send('anika', 'POST', `/tickets/${plain.reference}/assign`, {
        schedule: { start, end, onSite: true },
      }),
    );
    expect(
      (await calendar()).items.find((i) => i.reference === plain.reference && i.why !== 'due')
        ?.visit,
    ).toBeNull();

    // Clearing the booking clears both.
    const cleared = await ok<TicketView>(
      await send('anika', 'POST', `/tickets/${t.reference}/assign`, { schedule: null }),
    );
    expect([cleared.scheduleOnSite, cleared.scheduleRemindMinutes]).toEqual([false, null]);
    expect(
      (
        await send('anika', 'POST', `/tickets/${t.reference}/assign`, {
          schedule: { start, end, remindMinutes: 20000 },
        })
      ).status,
    ).toBe(400);
  });

  it('reminds the assignee once before a booked ticket slot, and again after it moves', async () => {
    const t = await ticket('v@visit-co.co.za');
    const soon = new Date(Date.now() + 10 * 60_000);
    const later = new Date(soon.getTime() + 3_600_000);
    const notes = async () =>
      (
        await db.pool.query(
          "SELECT title, body FROM notifications WHERE user_id = $1 AND kind = 'reminder' AND ticket_id = $2",
          [users.get('anika'), t.id],
        )
      ).rows;
    await ok(
      await send('anika', 'POST', `/tickets/${t.reference}/assign`, {
        schedule: {
          start: soon.toISOString(),
          end: later.toISOString(),
          onSite: true,
          remindMinutes: 15,
        },
      }),
    );
    await reminders.sweep();
    expect(await notes()).toEqual([
      { title: `Site visit soon: ${t.reference}`, body: `About v@visit-co.co.za (Plant)` },
    ]);
    await reminders.sweep();
    expect(await notes()).toHaveLength(1);
    // Moving the slot makes the reminder due again.
    await ok(
      await send('anika', 'POST', `/tickets/${t.reference}/assign`, {
        schedule: {
          start: new Date(soon.getTime() + 60_000).toISOString(),
          end: later.toISOString(),
        },
      }),
    );
    await reminders.sweep();
    expect(await notes()).toHaveLength(2);
    // No reminder chosen, none sent.
    const quiet = await ticket('v@visit-co.co.za');
    await ok(
      await send('anika', 'POST', `/tickets/${quiet.reference}/assign`, {
        schedule: { start: soon.toISOString(), end: later.toISOString(), remindMinutes: null },
      }),
    );
    await reminders.sweep();
    const count = await db.pool.query(
      "SELECT 1 FROM notifications WHERE kind = 'reminder' AND ticket_id = $1",
      [quiet.id],
    );
    expect(count.rowCount).toBe(0);
  });
  it('clears the booking extras wherever a booking is cleared (escalate, merge)', async () => {
    const co = await company('Clear Co');
    const c = await contact(co, 'c@clear-co.co.za');
    await site(co, 'Depot', [c]);
    const book = async (t: TicketView) =>
      ok(
        await send('anika', 'POST', `/tickets/${t.reference}/assign`, {
          schedule: {
            start: '2027-02-02T08:00:00.000Z',
            end: '2027-02-02T09:00:00.000Z',
            onSite: true,
          },
        }),
      );
    const a = await ticket('c@clear-co.co.za');
    await book(a);
    await ok(
      await send('anika', 'POST', `/tickets/${a.reference}/escalate`, { note: 'Needs a hand' }),
    );
    const afterEscalate = await ok<TicketView>(
      await send('anika', 'GET', `/tickets/${a.reference}`),
    );
    expect([afterEscalate.scheduledStart, afterEscalate.scheduleOnSite]).toEqual([null, false]);

    const keep = await ticket('c@clear-co.co.za');
    const folded = await ticket('c@clear-co.co.za');
    await book(folded);
    await ok(
      await send('lerato', 'POST', '/tickets-bulk/merge', {
        tickets: [keep.reference, folded.reference],
        keep: keep.reference,
      }),
    );
    const row = await db.pool.query(
      'SELECT schedule_on_site, schedule_remind_minutes FROM work_items WHERE id = $1',
      [folded.id],
    );
    expect(row.rows[0]).toEqual({ schedule_on_site: false, schedule_remind_minutes: null });
  });

  it('checks a site against the customer saved with it, and drops it on cancel or when a contact moves', async () => {
    const one = await company('Move One');
    const two = await company('Move Two');
    const a = await contact(one, 'a@move-one.co.za');
    const b = await contact(two, 'b@move-two.co.za');
    const a2 = await contact(one, 'a2@move-one.co.za');
    await site(one, 'One HQ', [a, a2]);
    const twoHq = await site(two, 'Two HQ', [b]);
    const t = await ticket('a@move-one.co.za');
    expect(t.site?.name).toBe('One HQ');
    // New requester and their customer's site together: allowed. Another customer's: refused.
    const third = await company('Move Three');
    const c3 = await contact(third, 'c@move-three.co.za');
    const threeHq = await site(third, 'Three HQ', [c3]);
    expect(
      (
        await send('anika', 'PATCH', `/tickets/${t.reference}`, {
          requesterEmail: 'b@move-two.co.za',
          siteId: threeHq,
        })
      ).status,
    ).toBe(400);
    const moved = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${t.reference}`, {
        requesterEmail: 'b@move-two.co.za',
        siteId: twoHq,
      }),
    );
    expect(moved.site?.name).toBe('Two HQ');
    // Re-saving the customer without a site change never brings a cleared site back.
    await ok(await send('anika', 'PATCH', `/tickets/${t.reference}`, { siteId: null }));
    const same = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${t.reference}`, {
        requesterEmail: 'b@move-two.co.za',
        subject: 'Renamed',
      }),
    );
    expect(same.site).toBeNull();

    // A contact moving to another customer takes their tickets' sites with them.
    const t2 = await ticket('a@move-one.co.za');
    expect(t2.site?.name).toBe('One HQ');
    await ok(await send('lerato', 'PATCH', `/customers/contacts/${a}`, { companyId: third }));
    const after = await ok<TicketView>(await send('anika', 'GET', `/tickets/${t2.reference}`));
    expect(after.site).toBeNull();
  });

  it('keeps the reminder as sent when the booking itself is unchanged, and drops the site on cancel', async () => {
    const t = await ticket('v@visit-co.co.za');
    const soon = new Date(Date.now() + 10 * 60_000);
    const later = new Date(soon.getTime() + 3_600_000);
    const schedule = { start: soon.toISOString(), end: later.toISOString() };
    await ok(await send('anika', 'POST', `/tickets/${t.reference}/assign`, { schedule }));
    await reminders.sweep();
    const sent = async () =>
      (await db.pool.query('SELECT schedule_reminded_for FROM work_items WHERE id = $1', [t.id]))
        .rows[0].schedule_reminded_for as Date | null;
    expect(await sent()).not.toBeNull();
    // Saving the same booking again does not make the reminder due again.
    await ok(await send('anika', 'POST', `/tickets/${t.reference}/assign`, { schedule }));
    expect(await sent()).not.toBeNull();
    const cancelled = await ok<TicketView>(
      await send('anika', 'POST', `/tickets/${t.reference}/cancel`),
    );
    expect(cancelled.site).toBeNull();
  });
});
