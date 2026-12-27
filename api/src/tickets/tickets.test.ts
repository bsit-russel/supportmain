import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  AgentOption,
  TicketChange,
  TicketPage,
  TicketTypeView,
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
import { cleanTags, searchQuery, withKindTag } from './tickets.service';

describe('tags', () => {
  it('trims them and drops empties and repeats, ignoring capitals', () => {
    expect(cleanTags([' Printers ', 'printers', '', 'VPN  access', 'vpn access'])).toEqual([
      'Printers',
      'VPN access',
    ]);
  });
});

describe('kind tags', () => {
  it('keeps one tag for the kind and drops any typed by hand', () => {
    expect(withKindTag(['Printers', 'project', ' SERVICE '], 'service')).toEqual([
      'Printers',
      'Service',
    ]);
    expect(withKindTag([], 'project')).toEqual(['Project']);
  });
});

describe('search words', () => {
  it('matches every word as a prefix, keeping only letters and digits', () => {
    expect(searchQuery('Printer jam')).toBe('printer:* & jam:*');
    expect(searchQuery("O'Brien & co | !x")).toBe('o:* & brien:* & co:* & x:*');
    expect(searchQuery('Café 3rd-floor')).toBe('café:* & 3rd:* & floor:*');
    expect(searchQuery(' &|! ')).toBeNull();
  });
});

/** Today's first ticket reference in South Africa, such as 261210-0001. */
const FIRST = `${new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Johannesburg',
  year: '2-digit',
  month: '2-digit',
  day: '2-digit',
})
  .format(new Date())
  .replaceAll('-', '')}-0001`;

describe.skipIf(!testDatabaseUrl)('ticket API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  let types: TicketTypeView[];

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

  /** Adds a customer company, and returns its ID. */
  const company = async (name: string, archived = false) =>
    (
      await db.pool.query(
        `INSERT INTO companies (organisation_id, name, archived_at) VALUES ($1, $2, $3) RETURNING id`,
        [ORG, name, archived ? new Date() : null],
      )
    ).rows[0].id as string;

  /** Adds a contact (a requester) at a company, or at none, and returns their ID. */
  const contact = async (email: string, companyId: string | null, displayName?: string) =>
    (
      await db.pool.query(
        `INSERT INTO requesters (organisation_id, email, display_name, company_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [ORG, email, displayName ?? null, companyId],
      )
    ).rows[0].id as string;

  const projectTypeId = async () =>
    (await db.pool.query('SELECT id FROM ticket_types WHERE is_project')).rows[0].id as string;

  const references = async (who: string, query = '') =>
    (await ok<TicketPage>(await send(who, 'GET', `/tickets${query}`))).tickets.map(
      (t) => t.reference,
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
    types = await ok<TicketTypeView[]>(await send('anika', 'GET', '/ticket-types'));
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('offers the ticket types in order', () => {
    expect(types.map((t) => t.name)).toEqual(['Question', 'Service request', 'Fault']);
  });

  it('creates a ticket as New and Medium, with a reference, requester and tidy tags', async () => {
    const ticket = await create('anika', {
      requesterName: 'Naledi Dlamini',
      teamNodeId: nodes.get('Service Desk'),
      typeId: types[2]!.id,
      tags: ['Printers', ' printers ', 'Ground floor'],
    });
    expect(ticket).toMatchObject({
      reference: FIRST,
      subject: 'Printer is jammed',
      status: 'new',
      priority: 'medium',
      channel: 'agent',
      type: { name: 'Fault' },
      team: { name: 'Service Desk' },
      assignee: null,
      requester: { email: 'naledi@customer.co.za', displayName: 'Naledi Dlamini' },
      tags: ['Ground floor', 'Printers', 'Service'],
      kind: 'service',
      closedAt: null,
    });
    const { rows } = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'ticket.created'",
    );
    expect(rows[0].details).toEqual({ reference: FIRST });
  });

  it('refuses a ticket for a team the person does not work, or with bad details', async () => {
    const res = await send('anika', 'POST', '/tickets', {
      subject: 'X',
      requesterEmail: 'a@b.co.za',
      teamNodeId: nodes.get('Field Services'),
    });
    expect(res.status).toBe(403);
    for (const body of [
      { subject: '  ', requesterEmail: 'a@b.co.za', teamNodeId: null },
      { subject: 'X', requesterEmail: 'not-an-email', teamNodeId: null },
      { subject: 'X', requesterEmail: 'a@b.co.za', teamNodeId: null, priority: 'whenever' },
      // The team must be chosen: one the person works, or null for the coordinators.
      { subject: 'X', requesterEmail: 'a@b.co.za' },
    ]) {
      expect((await send('anika', 'POST', '/tickets', body)).status).toBe(400);
    }
    // Someone with no team at all can't work tickets.
    await db.pool.query(
      "INSERT INTO users (organisation_id, email, display_name, status) VALUES ($1, 'nobody@example.com', 'No Team', 'active')",
      [ORG],
    );
    users.set(
      'nobody',
      (await db.pool.query("SELECT id FROM users WHERE email = 'nobody@example.com'")).rows[0].id,
    );
    expect((await send('nobody', 'GET', '/tickets')).status).toBe(403);
  });

  it('shows every ticket to everyone, but only the team can change it', async () => {
    expect(await references('anika')).toContain(FIRST);
    expect(await references('lerato')).toContain(FIRST); // manager of Support
    expect(await references('admin')).toContain(FIRST);
    // Field Services can see a Service Desk ticket...
    expect(await references('johan')).toContain(FIRST);
    expect((await send('johan', 'GET', `/tickets/${FIRST}`)).status).toBe(200);
    // ...but not change it.
    const change = await send('johan', 'PATCH', `/tickets/${FIRST}`, { priority: 'high' });
    expect(change.status).toBe(403);
    expect(((await change.json()) as { message: string }).message).toBe(
      'You can view this ticket, but only its team can change it.',
    );
  });

  it('opens a ticket by reference, typed loosely, or by ID, and records the look', async () => {
    const byRef = await ok<TicketView>(
      await send('anika', 'GET', `/tickets/${FIRST.replace('-', '')}`),
    );
    const byId = await ok<TicketView>(await send('anika', 'GET', `/tickets/${byRef.id}`));
    expect(byId.reference).toBe(FIRST);
    expect((await send('anika', 'GET', '/tickets/T-999999')).status).toBe(404);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM audit_events
       WHERE action = 'ticket.viewed' AND target_id = $1 AND actor_user_id = $2`,
      [byRef.id, users.get('anika')],
    );
    expect(rows[0].n).toBe(2);
  });

  it('puts tickets with no team in the Unassigned pool, seen by those who assign', async () => {
    const pooled = await create('anika', { subject: 'Where does this go?' });
    expect(pooled.team).toBeNull();
    expect(await references('sipho')).toContain(pooled.reference); // coordinator
    expect(await references('anika')).toContain(pooled.reference); // seen, not worked
    expect(await references('sipho', '?team=none')).toEqual([pooled.reference]);
  });

  it('takes a ticket out of the pool once someone has it, even with no team', async () => {
    const pooled = await create('anika', { subject: 'Taken by the admin' });
    const before = await references('sipho', '?team=none&assignee=none');
    expect(before).toContain(pooled.reference);
    await ok<TicketView>(
      await send('admin', 'POST', `/tickets/${pooled.reference}/assign`, {
        teamNodeId: null,
        assigneeUserId: users.get('admin'),
      }),
    );
    expect(await references('sipho', '?team=none&assignee=none')).not.toContain(pooled.reference);
    const count = await ok<{ count: number }>(await send('sipho', 'GET', '/tickets/pool-count'));
    const listed = await references('sipho', '?team=none&assignee=none');
    expect(count.count).toBe(listed.length);
  });

  it('lists unassigned tickets by what the person works (Home widget)', async () => {
    const desk = await create('anika', {
      subject: 'Desk one',
      teamNodeId: nodes.get('Service Desk'),
    });
    const field = await create('johan', {
      subject: 'Field one',
      teamNodeId: nodes.get('Field Services'),
    });
    const q = '?assignee=none&workable=true';
    // A team member sees their own team's, not the other team's.
    const mine = await references('anika', q);
    expect(mine).toContain(desk.reference);
    expect(mine).not.toContain(field.reference);
    // A manager sees down the branch (both teams under Support); a team lead only their team.
    const manager = await references('lerato', q);
    expect(manager).toEqual(expect.arrayContaining([desk.reference, field.reference]));
    const lead = await references('thabo', q);
    expect(lead).toContain(desk.reference);
    expect(lead).not.toContain(field.reference);
    // A coordinator is given every unassigned ticket, and so is a super admin.
    expect(await references('sipho', q)).toEqual(
      expect.arrayContaining([desk.reference, field.reference]),
    );
    expect(await references('admin', q)).toEqual(
      expect.arrayContaining([desk.reference, field.reference]),
    );
  });

  it('closes and reopens, keeping the closed time in step', async () => {
    const resolved = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${FIRST}`, { status: 'resolved' }),
    );
    expect(resolved.closedAt).not.toBeNull();
    const still = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${FIRST}`, { status: 'closed_no_response' }),
    );
    expect(still.closedAt).toBe(resolved.closedAt);
    const reopened = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${FIRST}`, {
        status: 'open',
        priority: 'high',
        tags: ['VPN'],
        subject: 'Printer and VPN',
      }),
    );
    expect(reopened).toMatchObject({
      status: 'open',
      priority: 'high',
      tags: ['Service', 'VPN'],
      subject: 'Printer and VPN',
      closedAt: null,
    });
    expect((await send('anika', 'PATCH', `/tickets/${FIRST}`, { colour: 'red' })).status).toBe(400);
    expect((await send('johan', 'PATCH', `/tickets/${FIRST}`, { status: 'new' })).status).toBe(403);
  });

  it('refuses a retired ticket type', async () => {
    await db.pool.query(
      "UPDATE ticket_types SET retired_at = now() WHERE name = 'Service request'",
    );
    const retired = types.find((t) => t.name === 'Service request')!;
    const res = await send('anika', 'PATCH', `/tickets/${FIRST}`, { typeId: retired.id });
    expect(res.status).toBe(400);
  });

  it('lets an agent take an unassigned team ticket, but only assigners hand tickets out', async () => {
    const ticket = await create('anika', { teamNodeId: nodes.get('Service Desk') });
    // Anika can't give it to Thabo...
    const toThabo = { assigneeUserId: users.get('thabo') };
    const assign = (who: string, body: unknown) =>
      send(who, 'POST', `/tickets/${ticket.reference}/assign`, body);
    expect((await assign('anika', toThabo)).status).toBe(403);
    // ...but can take it herself.
    const taken = await ok<TicketView>(
      await assign('anika', { assigneeUserId: users.get('anika') }),
    );
    expect(taken.assignee?.displayName).toBe('Anika van der Merwe');
    expect(await references('anika', '?assignee=me')).toContain(ticket.reference);
    // The coordinator can reassign within the team, but not to someone outside it.
    expect((await ok<TicketView>(await assign('sipho', toThabo))).assignee?.displayName).toBe(
      'Thabo Nkosi',
    );
    expect((await assign('sipho', { assigneeUserId: users.get('johan') })).status).toBe(400);
    // Moving it to another team needs the right to assign there too.
    const toField = { teamNodeId: nodes.get('Field Services') };
    expect((await assign('sipho', toField)).status).toBe(403);
    const moved = await ok<TicketView>(await assign('lerato', toField));
    expect(moved).toMatchObject({ team: { name: 'Field Services' }, assignee: null });
    expect(await references('johan')).toContain(ticket.reference);
    // Service Desk can still see it, but no longer change it.
    expect(
      (await send('anika', 'PATCH', `/tickets/${ticket.reference}`, { priority: 'low' })).status,
    ).toBe(403);
  });

  it('keeps who may give a ticket with no team to someone else as for a new ticket', async () => {
    const ticket = await create('anika', {});
    const assign = (who: string, body: unknown) =>
      send(who, 'POST', `/tickets/${ticket.reference}/assign`, body);
    // A team lead (Thabo) or manager (Lerato) can't hand it out while it stays teamless,
    // whether the person is outside their teams or inside them.
    for (const who of ['thabo', 'lerato']) {
      for (const person of ['johan', 'anika']) {
        const res = await assign(who, { assigneeUserId: users.get(person) });
        expect(res.status, `${who} to ${person}`).toBe(403);
        const explicit = await assign(who, { teamNodeId: null, assigneeUserId: users.get(person) });
        expect(explicit.status, `${who} to ${person}`).toBe(403);
      }
    }
    // Taking it yourself, and giving it to your own team with one of its people, still work.
    await ok(await assign('thabo', { assigneeUserId: users.get('thabo') }));
    const mine = await ok<TicketView>(
      await assign('thabo', {
        teamNodeId: nodes.get('Service Desk'),
        assigneeUserId: users.get('anika'),
      }),
    );
    expect(mine.assignee?.displayName).toBe('Anika van der Merwe');
    // Nor in two steps: the team can't be dropped with someone else still on the ticket.
    const drop = { teamNodeId: null, assigneeUserId: users.get('anika') };
    expect((await assign('thabo', drop)).status).toBe(403);
    await ok(await assign('thabo', { teamNodeId: null, assigneeUserId: null }));
    // Coordinators and super admins may; whoever holds it then stays through later changes.
    await ok(await assign('sipho', { assigneeUserId: users.get('johan') }));
    await ok(await assign('admin', { assigneeUserId: users.get('anika') }));
    await ok(await assign('thabo', { teamNodeId: null, assigneeUserId: users.get('anika') }));
  });

  it('lets only managers, coordinators and super admins give tickets to managers and admins', async () => {
    const desk = nodes.get('Service Desk')!;
    const names = async (who: string) =>
      (await ok<AgentOption[]>(await send(who, 'GET', `/teams/${desk}/agents`))).map(
        (a) => a.displayName,
      );
    // Thabo is a team lead: no managers or super admins in his list.
    const thabos = await names('thabo');
    expect(thabos).toContain('Anika van der Merwe');
    expect(thabos).toContain('Thabo Nkosi');
    expect(thabos).not.toContain('Ada Admin');
    expect(thabos).not.toContain('Lerato Mokoena');
    // The picker lists only the team's members and team lead, for everyone: higher tiers
    // take escalations and aren't offered.
    for (const who of ['sipho', 'lerato', 'admin']) {
      const list = await names(who);
      expect(list, who).toEqual(expect.arrayContaining(['Anika van der Merwe', 'Thabo Nkosi']));
      expect(list, who).not.toContain('Ada Admin');
      expect(list, who).not.toContain('Lerato Mokoena');
    }
    const ticket = await create('anika', { teamNodeId: desk });
    const path = `/tickets/${ticket.reference}/assign`;
    expect((await send('thabo', 'POST', path, { assigneeUserId: users.get('admin') })).status).toBe(
      403,
    );
    expect(
      (await send('thabo', 'POST', path, { assigneeUserId: users.get('lerato') })).status,
    ).toBe(403);
    await ok(await send('thabo', 'POST', path, { assigneeUserId: users.get('sipho') }));
    await ok(await send('sipho', 'POST', path, { assigneeUserId: users.get('admin') }));
    await ok(await send('lerato', 'POST', path, { assigneeUserId: users.get('lerato') }));
    await ok(await send('admin', 'POST', path, { assigneeUserId: users.get('lerato') }));
  });

  it('books a time for the assignee, shown in their Upcoming calendar', async () => {
    const ticket = await create('anika', { teamNodeId: nodes.get('Service Desk') });
    const path = `/tickets/${ticket.reference}/assign`;
    const slot = { start: '2026-12-14T09:00:00+02:00', end: '2026-12-14T11:00:00+02:00' };
    // A schedule needs a person, and only someone who assigns can book others.
    expect((await send('sipho', 'POST', path, { schedule: slot })).status).toBe(400);
    expect(
      (await send('anika', 'POST', path, { assigneeUserId: users.get('thabo'), schedule: slot }))
        .status,
    ).toBe(403);
    const booked = await ok<TicketView>(
      await send('sipho', 'POST', path, { assigneeUserId: users.get('thabo'), schedule: slot }),
    );
    expect(booked).toMatchObject({
      assignee: { displayName: 'Thabo Nkosi' },
      scheduledStart: '2026-12-14T07:00:00.000Z',
      scheduledEnd: '2026-12-14T09:00:00.000Z',
    });
    const upcoming = (who: string, from: string, to: string) =>
      references(
        who,
        `?assignee=me&sort=scheduled&scheduledFrom=${encodeURIComponent(from)}&scheduledTo=${encodeURIComponent(to)}`,
      );
    expect(await upcoming('thabo', '2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z')).toEqual([
      ticket.reference,
    ]);
    expect(await upcoming('thabo', '2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z')).toEqual([]);
    expect(await upcoming('anika', '2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z')).toEqual([]);

    // Thabo can move his own booking; the end must come after the start.
    expect(
      (await send('thabo', 'POST', path, { schedule: { start: slot.end, end: slot.start } }))
        .status,
    ).toBe(400);
    const moved = await ok<TicketView>(
      await send('thabo', 'POST', path, {
        schedule: { start: '2026-12-15T13:00:00+02:00', end: '2026-12-15T14:00:00+02:00' },
      }),
    );
    expect(moved.scheduledStart).toBe('2026-12-15T11:00:00.000Z');
    // Giving it to someone else drops the booking, which was Thabo's.
    const handed = await ok<TicketView>(
      await send('sipho', 'POST', path, { assigneeUserId: users.get('anika') }),
    );
    expect(handed).toMatchObject({ scheduledStart: null, scheduledEnd: null });
    const history = await ok<TicketChange[]>(
      await send('lerato', 'GET', `/tickets/${ticket.reference}/history`),
    );
    expect(history.filter((h) => h.change === 'scheduled')).toHaveLength(3);
  });

  it('lists who a team ticket can be given to, for those who assign there', async () => {
    const desk = nodes.get('Service Desk')!;
    const agents = await ok<AgentOption[]>(await send('sipho', 'GET', `/teams/${desk}/agents`));
    const names = agents.map((a) => a.displayName);
    expect(names).toEqual(expect.arrayContaining(['Anika van der Merwe', 'Thabo Nkosi']));
    expect(names).not.toContain('Johan Botha'); // Field Services
    expect(names).toEqual([...names].sort());
    // Each one passes the same check as assigning.
    for (const agent of agents) {
      const res = await send('admin', 'POST', '/tickets', {
        subject: 'Who can take this',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: desk,
        assigneeUserId: agent.id,
      });
      expect(res.status, agent.displayName).toBe(201);
    }
    // Agents who don't assign, and coordinators of other teams, can't list them.
    expect((await send('anika', 'GET', `/teams/${desk}/agents`)).status).toBe(403);
    expect(
      (await send('sipho', 'GET', `/teams/${nodes.get('Field Services')}/agents`)).status,
    ).toBe(403);
  });

  it('filters by status, priority, tag and requester, and suggests tags', async () => {
    expect(await references('admin', '?status=open')).toEqual([FIRST]);
    expect(await references('admin', '?priority=high,urgent')).toEqual([FIRST]);
    expect(await references('admin', '?tag=vpn')).toEqual([FIRST]);
    // Several tags together: the ticket must carry all of them.
    expect(await references('admin', '?tag=vpn,printers')).toEqual([]);
    expect(await references('admin', '?tag=VPN, vpn')).toEqual([FIRST]);
    const t = await ok<TicketView>(await send('admin', 'GET', `/tickets/${FIRST}`));
    expect((await references('admin', `?requester=${t.requester!.id}`)).length).toBeGreaterThan(1);
    expect((await send('admin', 'GET', '/tickets?status=sideways')).status).toBe(400);
    expect(await ok<string[]>(await send('anika', 'GET', '/tags?q=prin'))).toEqual(['Printers']);
  });

  it('keeps a history of who changed what, oldest first, which cannot be altered', async () => {
    const ticket = await create('anika', {
      subject: 'History check',
      teamNodeId: nodes.get('Service Desk'),
      tags: ['Old'],
    });
    const path = `/tickets/${ticket.reference}`;
    await ok(await send('anika', 'PATCH', path, { status: 'pending', tags: ['New'] }));
    await ok(await send('anika', 'PATCH', path, { priority: 'medium' })); // no change: no entry
    await ok(await send('sipho', 'POST', `${path}/assign`, { assigneeUserId: users.get('thabo') }));
    await ok(
      await send('anika', 'POST', `${path}/messages`, {
        kind: 'reply',
        body: 'Fixed',
        resolution: true,
      }),
    );
    const history = await ok<TicketChange[]>(await send('lerato', 'GET', `${path}/history`));
    expect(history.map((h) => [h.actor?.displayName, h.change, h.from, h.to])).toEqual([
      ['Anika van der Merwe', 'created', null, { reference: ticket.reference }],
      ['Anika van der Merwe', 'status', 'new', 'pending'],
      ['Anika van der Merwe', 'tags', ['Old'], ['New']],
      ['Sipho Dlamini', 'assignee', null, { id: users.get('thabo'), name: 'Thabo Nkosi' }],
      ['Anika van der Merwe', 'status', 'pending', 'resolved'],
    ]);
    expect((await send('johan', 'GET', `${path}/history`)).status).toBe(403);
    // Team leads and up see the history in full; agents and coordinators don't.
    expect((await send('anika', 'GET', `${path}/history`)).status).toBe(403);
    expect((await send('sipho', 'GET', `${path}/history`)).status).toBe(403);
    expect((await send('admin', 'GET', `${path}/history`)).status).toBe(200);
    await ok(
      await send('anika', 'PATCH', path, { requesterEmail: 'history.check@customer.co.za' }),
    );
    const full = JSON.stringify(await ok(await send('thabo', 'GET', `${path}/history`)));
    expect(full).toContain('history.check@customer.co.za');
    // A deleted person's recorded name shows as Former staff member.
    await db.pool.query("UPDATE users SET status = 'deleted' WHERE id = $1", [users.get('thabo')]);
    const after = JSON.stringify(await ok(await send('admin', 'GET', `${path}/history`)));
    await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [users.get('thabo')]);
    expect(after).toContain('Former staff member');
    expect(after).not.toContain('Thabo Nkosi');
    await withOrganisation(db.appPool, ORG, async (client) => {
      await client.query('SAVEPOINT s');
      await expect(client.query('DELETE FROM work_item_events')).rejects.toThrow(
        /permission denied/,
      );
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(client.query("UPDATE work_item_events SET change = 'x'")).rejects.toThrow(
        /permission denied/,
      );
    });
  });

  it('searches subjects, the conversation, requesters and references', async () => {
    const vpn = await create('anika', {
      subject: 'VPN keeps disconnecting',
      requesterEmail: 'gus@farm.co.za',
      requesterName: 'Gus Ferreira',
      teamNodeId: nodes.get('Service Desk'),
    });
    await ok(
      await send('anika', 'POST', `/tickets/${vpn.reference}/messages`, {
        kind: 'note',
        body: 'Router firmware looks outdated.',
      }),
    );
    const search = (who: string, q: string) => references(who, `?q=${encodeURIComponent(q)}`);
    expect(await search('anika', 'vpn disconn')).toEqual([vpn.reference]); // subject, prefixes
    expect(await search('anika', 'FIRMWARE')).toEqual([vpn.reference]); // the conversation
    expect(await search('anika', 'ferreira')).toEqual([vpn.reference]); // requester name
    expect(await search('anika', 'farm.co.za')).toEqual([vpn.reference]); // requester email
    expect(await search('anika', vpn.reference.toLowerCase())).toEqual([vpn.reference]);
    expect(await search('anika', 'disconnecting printer')).toEqual([]); // every word must match
    expect(await search('anika', '100%_')).toEqual([]); // odd characters are harmless
    // Everyone can see every ticket, so another team finds it too.
    expect(await search('johan', 'firmware')).toEqual([vpn.reference]);
  });

  it('sorts by priority, due date, update or age', async () => {
    const team = nodes.get('Field Services');
    const low = await create('johan', { subject: 'Low', priority: 'low', teamNodeId: team });
    const urgent = await create('johan', {
      subject: 'Urgent',
      priority: 'urgent',
      teamNodeId: team,
    });
    const high = await create('johan', { subject: 'High', priority: 'high', teamNodeId: team });
    const only = (refs: string[]) =>
      refs.filter((r) => [low, urgent, high].some((t) => t.reference === r));
    const sorted = async (sort: string) =>
      only(await references('johan', `?team=${team}&sort=${sort}`));
    expect(await sorted('priority')).toEqual([urgent, high, low].map((t) => t.reference));
    // A service ticket's due time comes from its SLA, so the shorter the target, the sooner.
    expect(await sorted('due')).toEqual([urgent, high, low].map((t) => t.reference));
    expect(await sorted('oldest')).toEqual([low, urgent, high].map((t) => t.reference));
    await ok(await send('johan', 'PATCH', `/tickets/${low.reference}`, { status: 'open' }));
    expect((await sorted('updated'))[0]).toBe(low.reference);
    expect((await send('johan', 'GET', '/tickets?sort=sideways')).status).toBe(400);
  });

  it('cancels a test ticket: customer details go, and it leaves searches and lists', async () => {
    const ticket = await create('anika', {
      subject: 'Qwerty asdfgh keyboard spam',
      requesterEmail: 'spam.test@customer.co.za',
      teamNodeId: nodes.get('Service Desk'),
    });
    const requester = await db.pool.query('SELECT requester_id FROM work_items WHERE id = $1', [
      ticket.id,
    ]);
    await db.pool.query(
      `INSERT INTO messages (organisation_id, work_item_id, kind, author_requester_id, body)
       VALUES ($1, $2, 'reply', $3, 'My phone number is 082 000 0000')`,
      [ORG, ticket.id, requester.rows[0].requester_id],
    );
    const path = `/tickets/${ticket.reference}`;
    // Only people who can work it can cancel it.
    expect((await send('johan', 'POST', `${path}/cancel`)).status).toBe(403);
    const cancelled = await ok<TicketView>(await send('anika', 'POST', `${path}/cancel`));
    // Once cancelled, everyone who works tickets can still view it (read-only).
    for (const who of ['anika', 'sipho', 'priya', 'lerato', 'admin']) {
      expect((await send(who, 'GET', path)).status, who).toBe(200);
    }
    expect(await references('anika', '?status=cancelled')).toContain(ticket.reference);
    expect(cancelled).toMatchObject({ status: 'cancelled', requester: null, scheduledStart: null });
    expect(cancelled.closedAt).not.toBeNull();
    // Viewing it shows no customer name or email on their blanked messages.
    const shown = await (await send('sipho', 'GET', `${path}/messages`)).text();
    expect(shown).not.toContain('spam.test@customer.co.za');
    expect(shown).toContain('Customer (removed)');
    const bodies = await db.pool.query('SELECT body FROM messages WHERE work_item_id = $1', [
      ticket.id,
    ]);
    expect(bodies.rows.map((r) => r.body)).toEqual(['Removed when the ticket was cancelled.']);

    // Gone from lists and searches; only a status filter for cancelled finds it.
    expect(await references('lerato')).not.toContain(ticket.reference);
    expect(await references('lerato', '?q=keyboard')).toEqual([]);
    expect(await references('lerato', `?q=${ticket.reference}`)).toEqual([]);
    // Inside the Cancelled view, a search looks through cancelled tickets only.
    expect(await references('lerato', '?status=cancelled&q=keyboard')).toEqual([ticket.reference]);
    expect(await references('lerato', '?status=cancelled')).toEqual([ticket.reference]);

    // It can't be changed any more, and the history shows only the status.
    for (const [method, sub, body] of [
      ['PATCH', '', { status: 'open' }],
      ['POST', '/cancel', undefined],
      ['POST', '/assign', { assigneeUserId: users.get('anika') }],
      ['POST', '/messages', { kind: 'note', body: 'Hello' }],
      ['POST', '/time', { startedAt: '2026-12-01T08:00:00Z', endedAt: '2026-12-01T09:00:00Z' }],
    ] as const) {
      expect((await send('lerato', method, `${path}${sub}`, body)).status, `${method} ${sub}`).toBe(
        409,
      );
    }
    const history = await ok<TicketChange[]>(await send('lerato', 'GET', `${path}/history`));
    expect(history.at(-1)).toMatchObject({ change: 'status', from: 'new', to: 'cancelled' });
    expect(JSON.stringify(history)).not.toContain('spam.test@customer.co.za');
    const audit = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'ticket.cancelled' AND target_id = $1",
      [ticket.id],
    );
    expect(audit.rows[0].details).toEqual({
      requesterRemoved: true,
      messagesBlanked: 1,
      contactsRemoved: 0,
    });
  });

  it('pages through older tickets, 50 at a time', async () => {
    for (let i = 0; i < 52; i += 1) {
      await create('admin', { subject: `Bulk ${i}`, teamNodeId: nodes.get('Onboarding') });
    }
    const first = await ok<TicketPage>(
      await send('admin', 'GET', `/tickets?team=${nodes.get('Onboarding')}`),
    );
    expect(first.tickets).toHaveLength(50);
    expect(first.next).not.toBeNull();
    const second = await ok<TicketPage>(
      await send('admin', 'GET', `/tickets?team=${nodes.get('Onboarding')}&offset=${first.next!}`),
    );
    expect(second.tickets).toHaveLength(2);
    expect(second.next).toBeNull();
    const all = [...first.tickets, ...second.tickets].map((x) => x.reference);
    expect(new Set(all).size).toBe(52);
  }, 30_000);
  it('makes a project ticket from the Project type, for admins, managers and coordinators only', async () => {
    const team = nodes.get('Service Desk');
    const adminTypes = await ok<TicketTypeView[]>(await send('admin', 'GET', '/ticket-types'));
    const projectType = adminTypes.find((t) => t.project)!;
    // Only people who may plan projects are offered the Project type.
    for (const who of ['sipho', 'lerato']) {
      const offered = await ok<TicketTypeView[]>(await send(who, 'GET', '/ticket-types'));
      expect(
        offered.some((t) => t.project),
        who,
      ).toBe(true);
    }
    for (const who of ['thabo', 'anika']) {
      const offered = await ok<TicketTypeView[]>(await send(who, 'GET', '/ticket-types'));
      expect(
        offered.some((t) => t.project),
        who,
      ).toBe(false);
      const res = await send(who, 'POST', '/tickets', {
        subject: 'Roll out new laptops',
        requesterEmail: 'it@customer.co.za',
        teamNodeId: team,
        typeId: projectType.id,
      });
      expect(res.status, who).toBe(403);
    }
    // A type is required.
    const noType = await send('admin', 'POST', '/tickets', {
      subject: 'No type',
      requesterEmail: 'it@customer.co.za',
      teamNodeId: team,
      typeId: null,
    });
    expect(noType.status).toBe(400);
    // Admins, managers and coordinators can; the Project tag is added by itself.
    const dueAt = '2027-02-01T10:00:00+02:00';
    const companyId = await company('Rollout Holdings');
    for (const who of ['admin', 'lerato', 'sipho']) {
      const t = await create(who, {
        subject: `Laptop rollout by ${who}`,
        teamNodeId: team,
        typeId: projectType.id,
        companyId,
        dueAt,
        tags: ['Hardware', 'service'],
      });
      expect(t.kind, who).toBe('project');
      expect(t.type?.name, who).toBe('Project');
      expect(t.tags, who).toEqual(['Hardware', 'Project']);
      expect(t.dueAt, who).toBe(new Date(dueAt).toISOString());
    }
    const project = (await ok<TicketPage>(await send('admin', 'GET', '/tickets?kind=project')))
      .tickets;
    expect(project.map((t) => t.kind)).toEqual(['project', 'project', 'project']);
    expect(await references('admin', `?kind=service&team=${team}`)).toContain(FIRST);
    expect(await references('admin', '?tag=project')).toHaveLength(3);
    // A type can't be cleared on any ticket.
    const clear = await send('admin', 'PATCH', `/tickets/${project[0]!.reference}`, {
      typeId: null,
    });
    expect(clear.status).toBe(400);
    // The kind tag can't be removed.
    const mine = project[0]!;
    const cleared = await ok<TicketView>(
      await send('admin', 'PATCH', `/tickets/${mine.reference}`, { tags: [] }),
    );
    expect(cleared.tags).toEqual(['Project']);
    // Everyone who works tickets sees them in the ordinary list.
    expect(await references('anika')).toContain(mine.reference);
  });

  it('never moves a ticket to or from the Project type, even for a super admin', async () => {
    const projectType = await projectTypeId();
    const byName = (name: string) => types.find((t) => t.name === name)!.id;
    const companyId = await company('Type Lock Ltd');
    const project = await create('admin', {
      subject: 'Office move',
      requesterEmail: undefined,
      teamNodeId: nodes.get('Service Desk'),
      typeId: projectType,
      companyId,
    });
    const service = await create('admin', {
      subject: 'Mouse broken',
      teamNodeId: nodes.get('Service Desk'),
      typeId: byName('Question'),
    });
    for (const who of ['admin', 'lerato', 'sipho', 'thabo']) {
      const toService = await send(who, 'PATCH', `/tickets/${project.reference}`, {
        typeId: byName('Fault'),
      });
      expect(toService.status, who).toBe(409);
      expect(((await toService.json()) as { message: string }).message).toBe(
        'A ticket can’t be changed to or from a Project ticket.',
      );
      const toProject = await send(who, 'PATCH', `/tickets/${service.reference}`, {
        typeId: projectType,
      });
      expect(toProject.status, who).toBe(409);
    }
    // Nothing changed, and nothing was recorded.
    const still = await ok<TicketView>(await send('admin', 'GET', `/tickets/${project.reference}`));
    expect(still).toMatchObject({ kind: 'project', type: { name: 'Project' }, tags: ['Project'] });
    // Re-saving the same type is fine; service types still swap among themselves.
    await ok(
      await send('admin', 'PATCH', `/tickets/${project.reference}`, { typeId: projectType }),
    );
    const swapped = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${service.reference}`, { typeId: byName('Fault') }),
    );
    expect(swapped).toMatchObject({ kind: 'service', type: { name: 'Fault' }, tags: ['Service'] });
  });

  it('gives a project ticket a company and mail contacts instead of a requester', async () => {
    const projectType = await projectTypeId();
    const team = nodes.get('Service Desk');
    const acme = await company('Acme Mining');
    const other = await company('Other Farms');
    const archived = await company('Gone Ltd', true);
    const thandi = await contact('thandi@acme.co.za', acme, 'Thandi Zulu');
    const piet = await contact('piet@acme.co.za', acme, 'Piet Pretorius');
    const outsider = await contact('olga@otherfarms.co.za', other, 'Olga Other');
    const loner = await contact('loner@gmail.com', null);
    const project = (body: Record<string, unknown>) =>
      send('lerato', 'POST', '/tickets', {
        subject: 'Network upgrade',
        teamNodeId: team,
        typeId: projectType,
        ...body,
      });

    // A company is required, and it must exist and not be archived.
    expect((await project({})).status).toBe(400);
    expect((await project({ companyId: archived })).status).toBe(400);
    expect((await project({ companyId: users.get('admin') })).status).toBe(400);
    // Contacts only from the ticket's company.
    expect((await project({ companyId: acme, contactIds: [outsider] })).status).toBe(400);
    expect((await project({ companyId: acme, contactIds: [thandi, loner] })).status).toBe(400);
    expect(
      (await project({ companyId: acme, contactIds: Array.from({ length: 51 }, () => thandi) }))
        .status,
    ).toBe(400);

    // No requester is needed.
    const made = await ok<TicketView>(
      await project({ companyId: acme, contactIds: [thandi, piet, thandi] }),
    );
    expect(made).toMatchObject({
      kind: 'project',
      requester: null,
      company: { id: acme, name: 'Acme Mining' },
    });
    expect(made.contacts.map((c) => c.email)).toEqual(['piet@acme.co.za', 'thandi@acme.co.za']);
    const path = `/tickets/${made.reference}`;

    // Contacts are replaced as a set, still only from the company.
    expect((await send('lerato', 'PATCH', path, { contactIds: [outsider] })).status).toBe(400);
    const one = await ok<TicketView>(await send('lerato', 'PATCH', path, { contactIds: [piet] }));
    expect(one.contacts).toEqual([
      { id: piet, email: 'piet@acme.co.za', displayName: 'Piet Pretorius' },
    ]);
    // The company can be changed (not to an archived one); contacts who don't belong go.
    expect((await send('lerato', 'PATCH', path, { companyId: archived })).status).toBe(400);
    const moved = await ok<TicketView>(await send('lerato', 'PATCH', path, { companyId: other }));
    expect(moved).toMatchObject({ company: { id: other, name: 'Other Farms' }, contacts: [] });
    // Company and contacts together: the contacts are checked against the new company.
    const both = await ok<TicketView>(
      await send('lerato', 'PATCH', path, { companyId: acme, contactIds: [thandi] }),
    );
    expect(both.contacts.map((c) => c.id)).toEqual([thandi]);
    // The company can't be cleared.
    expect((await send('lerato', 'PATCH', path, { companyId: null })).status).toBe(400);

    // The history shows company and contact changes.
    const history = await ok<TicketChange[]>(await send('lerato', 'GET', `${path}/history`));
    expect(
      history
        .filter((h) => h.change === 'company' || h.change === 'contacts')
        .map((h) => [h.change, h.from, h.to]),
    ).toEqual([
      ['contacts', [{ id: thandi, name: 'Thandi Zulu' }], []],
      ['company', { id: acme, name: 'Acme Mining' }, { id: other, name: 'Other Farms' }],
      ['contacts', [{ id: piet, name: 'Piet Pretorius' }], []],
      ['company', { id: other, name: 'Other Farms' }, { id: acme, name: 'Acme Mining' }],
      ['contacts', [], [{ id: thandi, name: 'Thandi Zulu' }]],
    ]);

    // Cancelling removes the contacts with the other customer details.
    const cancelled = await ok<TicketView>(await send('lerato', 'POST', `${path}/cancel`));
    expect(cancelled.contacts).toEqual([]);
    const { rows } = await db.pool.query(
      'SELECT count(*)::int AS n FROM ticket_contacts WHERE work_item_id = $1',
      [made.id],
    );
    expect(rows[0].n).toBe(0);
  });

  it('keeps service tickets to a requester, with no company or contacts of their own', async () => {
    const acme = await company('Service Only Ltd');
    const someone = await contact('someone@serviceonly.co.za', acme);
    const desk = nodes.get('Service Desk');
    // A requester is required for service tickets.
    const noRequester = await send('anika', 'POST', '/tickets', {
      subject: 'No requester',
      teamNodeId: desk,
    });
    expect(noRequester.status).toBe(400);
    for (const extra of [{ companyId: acme }, { contactIds: [someone] }]) {
      const res = await send('anika', 'POST', '/tickets', {
        subject: 'Service with company',
        requesterEmail: 'someone@serviceonly.co.za',
        teamNodeId: desk,
        ...extra,
      });
      expect(res.status).toBe(400);
    }
    const ticket = await create('anika', {
      subject: 'Plain service',
      requesterEmail: 'someone@serviceonly.co.za',
      teamNodeId: desk,
    });
    // Its company is its requester's.
    expect(ticket).toMatchObject({
      company: { id: acme, name: 'Service Only Ltd' },
      requester: { company: { id: acme } },
      contacts: [],
    });
    for (const body of [{ companyId: acme }, { contactIds: [someone] }, { contactIds: [] }]) {
      expect((await send('anika', 'PATCH', `/tickets/${ticket.reference}`, body)).status).toBe(400);
    }
  });

  it('filters, sorts and searches by the ticket’s company: a project’s own, else the requester’s', async () => {
    const projectType = await projectTypeId();
    const team = nodes.get('Field Services');
    const zulu = await company('Zebra Zulu Estates');
    // A service ticket whose requester is at the company...
    await contact('owner@zebrazulu.co.za', zulu);
    const service = await create('johan', {
      subject: 'Gate motor',
      requesterEmail: 'owner@zebrazulu.co.za',
      teamNodeId: team,
    });
    // ...and a project ticket for it with no requester at all.
    const project = await create('admin', {
      subject: 'CCTV install',
      requesterEmail: undefined,
      teamNodeId: team,
      typeId: projectType,
      companyId: zulu,
    });
    // A project ticket whose requester is elsewhere still counts for its own company.
    const elsewhere = await create('admin', {
      subject: 'Fence alarm',
      requesterEmail: 'naledi@customer.co.za',
      teamNodeId: team,
      typeId: projectType,
      companyId: zulu,
    });
    const mine = [service, project, elsewhere].map((t) => t.reference);
    expect((await references('admin', `?company=${zulu}`)).sort()).toEqual([...mine].sort());
    expect((await references('admin', '?q=zebra%20zulu')).sort()).toEqual([...mine].sort());
    const sorted = (
      await references('admin', `?team=${team}&sortColumn=company&sortDir=desc`)
    ).filter((r) => mine.includes(r));
    expect(sorted).toHaveLength(3);
    // Sorting by company puts them together, ahead of tickets with no company.
    const all = await references('admin', `?team=${team}&sortColumn=company&sortDir=asc`);
    const positions = mine.map((r) => all.indexOf(r)).sort((a, b) => a - b);
    expect(positions[2]! - positions[0]!).toBe(2);
  });
  it('applies the Visibility table to who sees, opens and changes each kind of ticket', async () => {
    const team = nodes.get('Service Desk')!;
    const project = await create('admin', {
      subject: 'Visibility project',
      requesterEmail: undefined,
      teamNodeId: team,
      typeId: await projectTypeId(),
      companyId: await company('Visibility Ltd'),
    });
    const service = await create('admin', {
      subject: 'Visibility service',
      teamNodeId: team,
      typeId: types[0]!.id,
    });
    const rules = async (changes: Record<string, unknown>) => {
      const defaults = Object.fromEntries(
        [
          'c_level',
          'executive',
          'lead',
          'team_lead',
          'coordinator',
          'member',
          'service_work',
          'project_work',
        ].map((g) => [g, { service: all, project: all }]),
      );
      return send('admin', 'PUT', '/admin/visibility/rules', {
        rules: { ...defaults, ...changes },
      });
    };
    const all = { see: true, open: true, edit: true };
    const seeOnly = { see: true, open: false, edit: false };
    const none = { see: false, open: false, edit: false };
    const readOnly = { see: true, open: true, edit: false };
    try {
      // Only super admins may change the table, and its rows must make sense.
      expect((await send('thabo', 'GET', '/admin/visibility')).status).toBe(403);
      expect((await send('thabo', 'PUT', '/admin/visibility/rules', {})).status).toBe(403);
      expect(
        (
          await rules({
            team_lead: { service: all, project: { see: false, open: true, edit: true } },
          })
        ).status,
      ).toBe(400);

      // Team leads can't see project tickets: they vanish from their list and can't be opened.
      await ok(await rules({ team_lead: { service: all, project: none } }));
      expect(await references('thabo')).not.toContain(project.reference);
      expect(await references('thabo')).toContain(service.reference);
      expect((await send('thabo', 'GET', `/tickets/${project.reference}`)).status).toBe(404);
      // The same table leaves managers and members alone.
      expect(await references('lerato')).toContain(project.reference);
      expect(await references('anika')).toContain(project.reference);
      // Kind filters and the access summary follow it.
      const mine = await ok<{ kinds: { open: string[]; edit: string[] } }>(
        await send('thabo', 'GET', '/access/me'),
      );
      expect(mine.kinds).toEqual({ open: ['service'], edit: ['service'] });

      // Seen but not opened, then opened but not changed.
      await ok(await rules({ team_lead: { service: all, project: seeOnly } }));
      expect(await references('thabo')).toContain(project.reference);
      expect((await send('thabo', 'GET', `/tickets/${project.reference}`)).status).toBe(404);
      await ok(await rules({ team_lead: { service: all, project: readOnly } }));
      expect((await send('thabo', 'GET', `/tickets/${project.reference}`)).status).toBe(200);
      const refused = await send('thabo', 'PATCH', `/tickets/${project.reference}`, {
        priority: 'high',
      });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { message: string }).message).toContain(
        'can’t change project tickets',
      );
      const fine = await send('thabo', 'PATCH', `/tickets/${service.reference}`, {
        priority: 'high',
      });
      expect(fine.status).toBe(200);

      // Whoever a ticket is assigned to keeps seeing and opening it, but can't change it.
      const assigned = await create('admin', {
        subject: 'Visibility assigned project',
        requesterEmail: undefined,
        teamNodeId: team,
        typeId: await projectTypeId(),
        companyId: await company('Visibility Assigned Ltd'),
      });
      await ok(
        await send('admin', 'POST', `/tickets/${assigned.reference}/assign`, {
          assigneeUserId: users.get('thabo'),
        }),
      );
      await ok(await rules({ team_lead: { service: all, project: none } }));
      expect(await references('thabo')).toContain(assigned.reference);
      expect((await send('thabo', 'GET', `/tickets/${assigned.reference}`)).status).toBe(200);
      expect(
        (await send('thabo', 'PATCH', `/tickets/${assigned.reference}`, { priority: 'high' }))
          .status,
      ).toBe(403);
      // Nobody is made a watcher of a ticket their group can't open.
      expect(
        (
          await send('admin', 'POST', `/tickets/${project.reference}/watchers`, {
            userId: users.get('thabo'),
          })
        ).status,
      ).toBe(400);
      // Managers lose the plan with the Change column, even though they plan projects.
      await ok(await rules({ lead: { service: all, project: readOnly } }));
      const plan = (who: string) =>
        send(who, 'POST', `/tickets/${project.reference}/plan/phases`, { name: 'Phase one' });
      expect((await plan('lerato')).status).toBe(403);
      expect((await plan('admin')).status).toBeLessThan(300);
      // ...and can't make project tickets either.
      const made = await send('lerato', 'POST', '/tickets', {
        subject: 'Not allowed',
        teamNodeId: team,
        typeId: await projectTypeId(),
        companyId: await company('Visibility Denied Ltd'),
      });
      expect(made.status).toBe(403);
      await ok(await rules({ team_lead: { service: all, project: none } }));

      // Someone still marked by name gets what the Project work row allows, until it is taken off.
      expect(await references('thabo')).not.toContain(project.reference);
      await db.pool.query('UPDATE users SET project_work = true WHERE id = $1', [
        users.get('thabo'),
      ]);
      expect(await references('thabo')).toContain(project.reference);
      await ok(
        await send('admin', 'DELETE', `/admin/visibility/project-work/${users.get('thabo')}`),
      );
      expect(await references('thabo')).not.toContain(project.reference);

      // The Project switch opens the row to a whole team, also when set on the group above...
      const switches = (node: string, body: object) =>
        send('admin', 'PUT', `/admin/visibility/groups/${node}`, body);
      await ok(await rules({ member: { service: all, project: none } }));
      expect(await references('anika')).not.toContain(project.reference);
      await ok(await switches(nodes.get('Support')!, { project: true }));
      expect(await references('anika')).toContain(project.reference);
      // ...the nearest group with it set decides...
      await ok(await switches(team, { project: false }));
      expect(await references('anika')).not.toContain(project.reference);
      // ...and off takes the kind away even where the table allows it.
      await ok(await rules({}));
      expect(await references('anika')).not.toContain(project.reference);
      expect((await send('anika', 'GET', `/tickets/${project.reference}`)).status).toBe(404);
      expect(await references('anika')).toContain(service.reference);
      // A manager above the team is placed on the department, so the team's switch isn't theirs.
      expect(await references('lerato')).toContain(project.reference);
      await ok(await switches(team, { project: null }));
      expect(await references('anika')).toContain(project.reference);
      // Nobody makes a ticket they couldn't open, nor is offered the kind.
      await ok(await switches(team, { service: false }));
      const body = {
        subject: 'Hidden from its maker',
        requesterEmail: 'x@example.net',
        teamNodeId: team,
        typeId: service.type!.id,
      };
      expect((await send('anika', 'POST', '/tickets', body)).status).toBe(403);
      expect(await ok(await send('anika', 'GET', '/ticket-types'))).toEqual([]);
      // A service ticket given to them stays theirs to open, not to change.
      const given = await create('admin', {
        subject: 'Given by name',
        teamNodeId: team,
        typeId: service.type!.id,
        assigneeUserId: users.get('anika'),
      });
      expect((await send('anika', 'GET', `/tickets/${given.reference}`)).status).toBe(200);
      const patch = { priority: 'high' };
      expect((await send('anika', 'PATCH', `/tickets/${given.reference}`, patch)).status).toBe(403);
      await ok(await switches(team, { service: null }));
      expect((await send('lerato', 'PUT', `/admin/visibility/groups/${team}`, {})).status).toBe(
        403,
      );
      const audit = await db.pool.query(
        "SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'visibility.%'",
      );
      expect(audit.rows[0].n).toBeGreaterThanOrEqual(5);
    } finally {
      await ok(await rules({}));
      await db.pool.query('UPDATE users SET project_work = false');
      await db.pool.query('UPDATE tree_nodes SET works_service = NULL, works_projects = NULL');
    }
    expect(await references('thabo')).toContain(project.reference);
  });

  it('lets one team see, open and change another team’s tickets, and nothing more', async () => {
    const desk = nodes.get('Service Desk')!;
    const field = nodes.get('Field Services')!;
    const support = nodes.get('Support')!;
    const projects = nodes.get('Projects')!;
    const none = { see: false, open: false, edit: false };
    const all = { see: true, open: true, edit: true };
    const table = Object.fromEntries(
      [
        'c_level',
        'executive',
        'lead',
        'team_lead',
        'coordinator',
        'member',
        'service_work',
        'project_work',
      ].map((g) => [g, { service: all, project: all }]),
    );
    const give = (node: string, teamAccess: object[]) =>
      send('admin', 'PUT', `/admin/visibility/groups/${node}`, { teamAccess });
    const target = await create('admin', {
      subject: 'Shared with another team',
      teamNodeId: desk,
      typeId: types[0]!.id,
    });
    const project = await create('admin', {
      subject: 'Project shared with another team',
      requesterEmail: undefined,
      teamNodeId: desk,
      typeId: await projectTypeId(),
      companyId: await company('Shared Projects Ltd'),
    });
    const elsewhere = await create('admin', {
      subject: 'Not shared',
      requesterEmail: undefined,
      teamNodeId: projects,
      typeId: await projectTypeId(),
      companyId: await company('Unshared Projects Ltd'),
    });
    const change = (who: string, ref: string) =>
      send(who, 'PATCH', `/tickets/${ref}`, { priority: 'high' });
    try {
      // Johan works in Field Services. By default he opens the desk's tickets, not changes them.
      expect((await send('johan', 'GET', `/tickets/${target.reference}`)).status).toBe(200);
      expect((await change('johan', target.reference)).status).toBe(403);
      // With the table hiding project tickets from members, only a grant shows them.
      await ok(
        await send('admin', 'PUT', '/admin/visibility/rules', {
          rules: { ...table, member: { service: all, project: none } },
        }),
      );
      expect(await references('johan')).not.toContain(project.reference);

      await ok(await give(field, [{ targetId: desk, open: false, edit: false }]));
      expect(await references('johan')).toContain(project.reference);
      expect((await send('johan', 'GET', `/tickets/${project.reference}`)).status).toBe(404);
      await ok(await give(field, [{ targetId: desk, open: true, edit: false }]));
      expect((await send('johan', 'GET', `/tickets/${project.reference}`)).status).toBe(200);
      expect((await change('johan', project.reference)).status).toBe(403);
      // He can be asked to follow it now that he can open it.
      await ok(
        await send('admin', 'POST', `/tickets/${project.reference}/watchers`, {
          userId: users.get('johan'),
        }),
      );
      await ok(await give(field, [{ targetId: desk, open: true, edit: true }]));
      expect((await change('johan', project.reference)).status).toBe(200);
      expect((await change('johan', target.reference)).status).toBe(200);
      expect(
        (
          await send('johan', 'POST', `/tickets/${project.reference}/plan/phases`, {
            name: 'By another team',
          })
        ).status,
      ).toBeLessThan(300);
      const mine = await ok<{ teamAccess: { open: string[]; edit: string[] } }>(
        await send('johan', 'GET', '/access/me'),
      );
      expect(mine.teamAccess).toEqual({ open: [desk], edit: [desk] });

      // Nothing else comes with it: other groups' tickets, assigning, or creating there.
      expect(await references('johan')).not.toContain(elsewhere.reference);
      expect(
        (
          await send('johan', 'POST', `/tickets/${target.reference}/assign`, {
            assigneeUserId: users.get('johan'),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await send('johan', 'POST', '/tickets', {
            subject: 'Into another team',
            requesterEmail: 'x@example.net',
            teamNodeId: desk,
            typeId: types[0]!.id,
          })
        ).status,
      ).toBe(403);
      // It only goes one way.
      const fields = await create('johan', {
        subject: 'Field’s own',
        teamNodeId: field,
        typeId: types[0]!.id,
      });
      expect((await change('anika', fields.reference)).status).toBe(403);
      // Changing isn't taking: the other team's ticket can't be merged away into his own, and
      // isn't offered among the unassigned ones to take.
      const merge = (keep: string) =>
        send('johan', 'POST', '/tickets-bulk/merge', {
          tickets: [target.reference, fields.reference],
          keep,
        });
      expect((await merge(fields.reference)).status).toBe(403);
      const free = await ok<{ tickets: { reference: string }[] }>(
        await send('johan', 'GET', '/tickets?assignee=none&workable=true'),
      );
      expect(free.tickets.map((x) => x.reference)).not.toContain(target.reference);
      expect((await merge(target.reference)).status).toBeLessThan(300);

      // Given on a department, to a department: the teams below both count.
      await ok(await give(field, []));
      expect((await change('johan', target.reference)).status).toBe(403);
      await ok(await give(support, [{ targetId: projects, open: true, edit: true }]));
      expect(await references('johan')).toContain(elsewhere.reference);
      expect((await change('johan', elsewhere.reference)).status).toBe(200);

      // Refused: itself, unknown groups, the same group twice, change without open, not an admin.
      const bad = [
        [{ targetId: field, open: true, edit: false }],
        [{ targetId: users.get('johan'), open: true, edit: false }],
        [
          { targetId: desk, open: true, edit: false },
          { targetId: desk, open: true, edit: true },
        ],
        [{ targetId: desk, open: false, edit: true }],
      ];
      for (const list of bad) expect((await give(field, list)).status).toBe(400);
      expect(
        (await send('lerato', 'PUT', `/admin/visibility/groups/${field}`, { teamAccess: [] }))
          .status,
      ).toBe(403);
      // Removing a group takes its access along, and says so in the audit log.
      const extra = await ok<{ id: string }>(
        await send('admin', 'POST', '/admin/tree', {
          kind: 'team',
          name: 'Short-lived',
          parentId: support,
        }),
      );
      await ok(await give(field, [{ targetId: extra.id, open: true, edit: false }]));
      expect((await send('admin', 'DELETE', `/admin/tree/${extra.id}`)).status).toBeLessThan(300);
      const audit = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'visibility.team_access_changed' ORDER BY occurred_at, id",
      );
      expect(audit.rows.map((r) => (r.details as { to: string }).to)).toEqual([
        'see',
        'see, open',
        'see, open, change',
        'nothing extra',
        'see, open, change',
        'see, open',
        'nothing extra',
      ]);
    } finally {
      await db.pool.query('DELETE FROM node_ticket_access');
      await db.pool.query('DELETE FROM visibility_rules');
    }
  });

  it('lets an admin choose which groups manage customers, and so see rates', async () => {
    const choose = (groups: string[]) =>
      send('admin', 'PUT', '/admin/visibility/customers', { groups });
    const add = (who: string, name: string) => send(who, 'POST', '/customers', { name });
    try {
      const before = await ok<{ customerGroups: string[] }>(
        await send('admin', 'GET', '/admin/visibility'),
      );
      expect(before.customerGroups).toEqual(['c_level', 'executive', 'lead', 'coordinator']);
      expect((await add('lerato', 'Box One')).status).toBe(201);
      expect((await add('anika', 'Box Two')).status).toBe(403);
      const id = await company('Box Rates');
      expect((await send('anika', 'GET', `/agreements/${id}`)).status).toBe(403);
      await ok(await choose(['member']));
      expect((await add('anika', 'Box Two')).status).toBe(201);
      expect((await send('anika', 'GET', `/agreements/${id}`)).status).toBe(200);
      expect((await add('lerato', 'Box Three')).status).toBe(403);
      expect((await send('lerato', 'GET', `/agreements/${id}`)).status).toBe(403);
      expect((await add('admin', 'Box Four')).status).toBe(201);
      expect((await choose(['project_work'])).status).toBe(400);
      expect((await send('lerato', 'PUT', '/admin/visibility/customers', {})).status).toBe(403);
    } finally {
      await db.pool.query('DELETE FROM group_abilities');
    }
  });
});
