import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CompanySlaView, MessageView, SlaSettingsView, TicketView } from '@supportmain/shared';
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
import { SlaSweepService } from './sla-sweep.service';

describe.skipIf(!testDatabaseUrl)('SLA timers', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let sweep: SlaSweepService;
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

  const editable = async () => {
    const view = await ok<SlaSettingsView>(await send('admin', 'GET', '/sla/settings'));
    const copy: Partial<SlaSettingsView> = { ...view };
    delete copy.timeZone;
    return copy as Omit<SlaSettingsView, 'timeZone'>;
  };
  const create = (body: Record<string, unknown>) =>
    send('anika', 'POST', '/tickets', {
      requesterEmail: 'naledi@customer.co.za',
      teamNodeId: nodes.get('Service Desk'),
      ...body,
    }).then((r) => ok<TicketView>(r));
  const get = (t: TicketView) =>
    send('anika', 'GET', `/tickets/${t.reference}`).then((r) => ok<TicketView>(r));
  const notificationsFor = async (name: string, ticket: TicketView) =>
    (
      await db.pool.query(
        "SELECT title FROM notifications WHERE user_id = $1 AND ticket_id = $2 AND kind = 'sla' ORDER BY created_at",
        [users.get(name), ticket.id],
      )
    ).rows.map((r) => r.title as string);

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
    sweep = app.get(SlaSweepService);
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('starts the clock on a new service ticket with the default targets', async () => {
    const t = await create({ subject: 'Printer offline' });
    expect(t.sla).toMatchObject({
      always: false,
      response: { state: 'running', targetMinutes: 240 },
      resolution: { state: 'running', targetMinutes: 960 },
    });
    // A service ticket's due time is its SLA resolution time; a typed one is ignored.
    expect(t.dueAt).toBe(t.sla!.resolution.dueAt);
    const typed = await create({ subject: 'Typed due', dueAt: '2030-01-01T00:00:00Z' });
    expect(typed.dueAt).toBe(typed.sla!.resolution.dueAt);
    const patched = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${t.reference}`, { dueAt: '2030-01-01T00:00:00Z' }),
    );
    expect(patched.dueAt).toBe(patched.sla!.resolution.dueAt);
  });

  it('reports business time left on the list and the ticket, and negative once breached', async () => {
    const t = await create({ subject: 'Time left' });
    const list = await ok<{ tickets: TicketView[] }>(await send('anika', 'GET', '/tickets'));
    const listed = list.tickets.find((x) => x.reference === t.reference)!;
    const one = await ok<TicketView>(await send('anika', 'GET', `/tickets/${t.reference}`));
    for (const v of [listed, one]) {
      expect(v.sla!.resolution.leftMinutes).toBeGreaterThan(0);
      expect(v.sla!.resolution.leftMinutes).toBeLessThanOrEqual(960);
      expect(v.sla!.response.leftMinutes).toBeLessThanOrEqual(240);
    }
    // Make the response overdue by moving its due time into the past.
    await db.pool.query(
      "UPDATE ticket_sla SET response_due_at = now() - interval '3 days' WHERE work_item_id = $1",
      [t.id],
    );
    const late = await ok<TicketView>(await send('anika', 'GET', `/tickets/${t.reference}`));
    expect(late.sla!.response.leftMinutes).toBeLessThan(0);
  });

  it('switches to the new priority’s targets when saved', async () => {
    const t = await create({ subject: 'Switch down' });
    const urgent = await ok<TicketView>(
      await send('anika', 'PATCH', `/tickets/${t.reference}`, { priority: 'urgent' }),
    );
    expect(urgent.sla!.response.targetMinutes).toBe(60);
    expect(urgent.sla!.resolution.targetMinutes).toBe(240);
    expect(new Date(urgent.dueAt!).getTime()).toBeLessThanOrEqual(new Date(t.dueAt!).getTime());
  });

  it('pauses on a public reply, meets the response target, and runs again when reopened', async () => {
    const t = await create({ subject: 'Reply pauses' });
    await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${t.reference}/messages`, {
        kind: 'reply',
        body: 'Hi',
      }),
    );
    const paused = await get(t);
    expect(paused.status).toBe('pending');
    expect(paused.sla!.response.state).toBe('met');
    expect(paused.sla!.resolution.state).toBe('paused');
    await ok(await send('anika', 'PATCH', `/tickets/${t.reference}`, { status: 'open' }));
    const running = await get(t);
    expect(running.sla!.resolution.state).toBe('running');
    expect(running.sla!.response.state).toBe('met'); // the first answer stays the answer
    const runs = await db.pool.query(
      'SELECT count(*)::int AS n FROM ticket_sla_runs WHERE work_item_id = $1',
      [t.id],
    );
    expect(runs.rows[0].n).toBe(2);
    // Resolving finishes both clocks.
    await ok(await send('anika', 'PATCH', `/tickets/${t.reference}`, { status: 'resolved' }));
    const done = await get(t);
    expect(done.sla!.resolution.state).toBe('met');
  });

  it('keeps how a closed ticket went when the settings change later', async () => {
    const t = await create({ subject: 'Closed before the change' });
    await ok(await send('anika', 'PATCH', `/tickets/${t.reference}`, { status: 'resolved' }));
    const before = await db.pool.query(
      'SELECT resolution_breached, response_breached FROM ticket_sla WHERE work_item_id = $1',
      [t.id],
    );
    expect(before.rows[0].resolution_breached).toBe(false);
    const body = await editable();
    await ok(await send('admin', 'PUT', '/sla/settings', body));
    const marked = await db.pool.query('SELECT stale FROM ticket_sla WHERE work_item_id = $1', [
      t.id,
    ]);
    expect(marked.rows[0].stale).toBe(false); // finished clocks are not worked out again
  });

  it('gives project tickets no SLA, and removes it when a ticket is cancelled', async () => {
    const t = await create({ subject: 'To cancel' });
    await ok(await send('anika', 'POST', `/tickets/${t.reference}/cancel`));
    const left = await db.pool.query('SELECT 1 FROM ticket_sla WHERE work_item_id = $1', [t.id]);
    expect(left.rowCount).toBe(0);
    expect((await get(t)).sla).toBeNull();
  });

  describe('settings', () => {
    it('lets everyone who works tickets read them, and only super admins change them', async () => {
      const settings = await ok<SlaSettingsView>(await send('anika', 'GET', '/sla/settings'));
      expect(settings.targets.map((x) => x.priority)).toEqual(['urgent', 'high', 'medium', 'low']);
      expect(settings.hours.week[1]).toEqual([480, 1020]);
      expect(settings.hours.week[0]).toBeNull();
      expect(settings.hours.skipHolidays).toBe(true);
      expect(settings.amberPercent).toBe(80);
      expect(settings.redPercent).toBe(90);
      expect(settings.amberNotify).toEqual(['assignee', 'team_lead']);
      expect(settings.redNotify).toEqual(['assignee', 'team_lead', 'manager']);
      const { timeZone, ...body } = settings;
      expect(timeZone).toBe('Africa/Johannesburg');
      expect((await send('anika', 'PUT', '/sla/settings', body)).status).toBe(403);
      expect((await send('lerato', 'PUT', '/sla/settings', body)).status).toBe(403);
    });

    it('refuses nonsense', async () => {
      const body = await editable();
      const bad = (patch: object) => send('admin', 'PUT', '/sla/settings', { ...body, ...patch });
      expect((await bad({ amberPercent: 95 })).status).toBe(400);
      expect(
        (
          await bad({
            hours: { week: [null, null, null, null, null, null, null], skipHolidays: true },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await bad({
            targets: body.targets.map((x) => ({
              ...x,
              responseMinutes: 999,
              resolutionMinutes: 10,
            })),
          })
        ).status,
      ).toBe(400);
      expect((await bad({ amberNotify: ['assignee', 'assignee'] })).status).toBe(400);
      expect((await bad({ extra: 1 })).status).toBe(400);
    });

    it('applies a changed default to open tickets once the worker has run', async () => {
      const t = await create({ subject: 'Policy change', priority: 'low' });
      expect(t.sla!.resolution.targetMinutes).toBe(2400);
      const body = await editable();
      const targets = body.targets.map((x) =>
        x.priority === 'low' ? { ...x, responseMinutes: 120, resolutionMinutes: 600 } : x,
      );
      await ok(await send('admin', 'PUT', '/sla/settings', { ...body, targets }));
      expect((await get(t)).sla!.resolution.targetMinutes).toBe(2400); // not yet
      await sweep.refresh(ORG);
      expect((await get(t)).sla!.resolution.targetMinutes).toBe(600);
      const audit = await db.pool.query(
        "SELECT 1 FROM audit_events WHERE action = 'sla.settings_changed'",
      );
      expect(audit.rowCount).toBeGreaterThan(0);
    });
  });

  describe('per customer', () => {
    let company: string;

    beforeAll(async () => {
      company = (
        await db.pool.query(
          "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Breakfix Co') RETURNING id",
          [ORG],
        )
      ).rows[0].id;
      await db.pool.query(
        "INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, 'breakfix.co.za')",
        [ORG, company],
      );
    });

    it('overrides only the priorities and hours it sets, and inherits the rest', async () => {
      const before = await ok<CompanySlaView>(
        await send('anika', 'GET', `/sla/companies/${company}`),
      );
      expect(before.overrides).toEqual([]);
      expect(before.ownHours).toBeNull();
      const urgent = before.effective.find((x) => x.priority === 'urgent')!;
      const t = await create({
        subject: 'Server down',
        requesterEmail: 'it@breakfix.co.za',
        priority: 'urgent',
      });
      expect(t.sla!.always).toBe(false);
      const body = {
        overrides: [
          { priority: 'urgent', responseMinutes: 15, resolutionMinutes: 120, clock: 'always' },
        ],
        ownHours: null,
      };
      expect((await send('anika', 'PUT', `/sla/companies/${company}`, body)).status).toBe(403);
      const after = await ok<CompanySlaView>(
        await send('admin', 'PUT', `/sla/companies/${company}`, body),
      );
      expect(after.overrides).toHaveLength(1);
      expect(after.effective.find((x) => x.priority === 'urgent')).toMatchObject({
        responseMinutes: 15,
        clock: 'always',
      });
      expect(after.effective.find((x) => x.priority === 'high')).toEqual(
        before.effective.find((x) => x.priority === 'high'),
      );
      expect(urgent.responseMinutes).toBe(60);
      await sweep.refresh(ORG);
      const updated = await get(t);
      expect(updated.sla).toMatchObject({
        always: true,
        response: { targetMinutes: 15 },
        resolution: { targetMinutes: 120 },
      });
      // Another customer's ticket is untouched.
      const other = await create({ subject: 'Elsewhere', priority: 'urgent' });
      expect(other.sla!.always).toBe(false);
      expect(other.sla!.response.targetMinutes).toBe(60);
      // Clearing the override returns to the default.
      await ok(
        await send('admin', 'PUT', `/sla/companies/${company}`, { overrides: [], ownHours: null }),
      );
      await sweep.refresh(ORG);
      expect((await get(t)).sla!.always).toBe(false);
    });

    it('can have its own opening hours', async () => {
      const t = await create({ subject: 'Own hours', requesterEmail: 'it@breakfix.co.za' });
      const week = [
        null,
        [360, 1080],
        [360, 1080],
        [360, 1080],
        [360, 1080],
        [360, 1080],
        [480, 780],
      ];
      const view = await ok<CompanySlaView>(
        await send('admin', 'PUT', `/sla/companies/${company}`, {
          overrides: [],
          ownHours: { week, skipHolidays: false },
        }),
      );
      expect(view.ownHours!.week[6]).toEqual([480, 780]);
      expect(view.effectiveHours.skipHolidays).toBe(false);
      await sweep.refresh(ORG);
      expect((await get(t)).sla).not.toBeNull();
      await ok(
        await send('admin', 'PUT', `/sla/companies/${company}`, { overrides: [], ownHours: null }),
      );
      expect(
        (await ok<CompanySlaView>(await send('admin', 'GET', `/sla/companies/${company}`)))
          .ownHours,
      ).toBeNull();
    });

    it('404s for a customer that does not exist', async () => {
      expect(
        (await send('anika', 'GET', '/sla/companies/00000000-0000-4000-8000-000000000000')).status,
      ).toBe(404);
    });
  });

  describe('warnings', () => {
    async function ticketWithClockAt(past: 'amber' | 'red' | 'due') {
      const t = await create({
        subject: `Warn ${past}`,
        assigneeUserId: users.get('anika'),
      });
      const cols = {
        amber: ['resolution_amber_at'],
        red: ['resolution_amber_at', 'resolution_red_at'],
        due: ['resolution_amber_at', 'resolution_red_at', 'resolution_due_at'],
      }[past];
      await db.pool.query(
        `UPDATE ticket_sla SET ${cols.map((c) => `${c} = now() - interval '1 minute'`).join(', ')} WHERE work_item_id = $1`,
        [t.id],
      );
      return t;
    }

    it('sends amber to the agent and team lead, once', async () => {
      const t = await ticketWithClockAt('amber');
      await sweep.alert(ORG);
      expect(await notificationsFor('anika', t)).toEqual([`SLA yellow: ${t.reference}`]);
      expect(await notificationsFor('thabo', t)).toEqual([`SLA yellow: ${t.reference}`]);
      expect(await notificationsFor('lerato', t)).toEqual([]); // the manager waits for red
      await sweep.alert(ORG);
      expect(await notificationsFor('anika', t)).toHaveLength(1); // not sent again
    });

    it('then red adds the manager, and breached follows', async () => {
      const t = await ticketWithClockAt('amber');
      await sweep.alert(ORG);
      await db.pool.query(
        "UPDATE ticket_sla SET resolution_red_at = now() - interval '1 second' WHERE work_item_id = $1",
        [t.id],
      );
      await sweep.alert(ORG);
      expect(await notificationsFor('lerato', t)).toEqual([`SLA amber: ${t.reference}`]);
      expect(await notificationsFor('anika', t)).toEqual([
        `SLA yellow: ${t.reference}`,
        `SLA amber: ${t.reference}`,
      ]);
      await db.pool.query(
        "UPDATE ticket_sla SET resolution_due_at = now() - interval '1 second' WHERE work_item_id = $1",
        [t.id],
      );
      await sweep.alert(ORG);
      expect(await notificationsFor('thabo', t)).toEqual([
        `SLA yellow: ${t.reference}`,
        `SLA amber: ${t.reference}`,
        `SLA breached: ${t.reference}`,
      ]);
    });

    it('sends only the latest stage when several came due together', async () => {
      const t = await ticketWithClockAt('due');
      await sweep.alert(ORG);
      expect(await notificationsFor('anika', t)).toEqual([`SLA breached: ${t.reference}`]);
    });

    it('uses the recipients an admin chose', async () => {
      const body = await editable();
      await ok(
        await send('admin', 'PUT', '/sla/settings', {
          ...body,
          amberNotify: ['manager', 'coordinator'],
        }),
      );
      const t = await ticketWithClockAt('amber');
      await sweep.alert(ORG);
      expect(await notificationsFor('anika', t)).toEqual([]);
      expect(await notificationsFor('lerato', t)).toEqual([`SLA yellow: ${t.reference}`]);
      expect(await notificationsFor('sipho', t)).toEqual([`SLA yellow: ${t.reference}`]);
      await ok(await send('admin', 'PUT', '/sla/settings', body));
    });

    it('does not tell a group about tickets its Visibility row stops it opening', async () => {
      await db.pool.query(
        `INSERT INTO visibility_rules (organisation_id, grp, kind, can_see, can_open, can_edit)
         VALUES ($1, 'lead', 'service', true, false, false)`,
        [ORG],
      );
      try {
        const t = await ticketWithClockAt('red');
        await sweep.alert(ORG);
        expect(await notificationsFor('anika', t)).toEqual([`SLA amber: ${t.reference}`]); // the assignee
        expect(await notificationsFor('thabo', t)).toEqual([`SLA amber: ${t.reference}`]);
        expect(await notificationsFor('lerato', t)).toEqual([]); // managers can't open service tickets
      } finally {
        await db.pool.query("DELETE FROM visibility_rules WHERE grp = 'lead'");
      }
    });

    it('says nothing for a ticket waiting on the customer, and starts old tickets quietly', async () => {
      const t = await create({ subject: 'Waiting', assigneeUserId: users.get('anika') });
      await ok<MessageView>(
        await send('anika', 'POST', `/tickets/${t.reference}/messages`, {
          kind: 'reply',
          body: 'Hi',
        }),
      );
      const row = await db.pool.query('SELECT * FROM ticket_sla WHERE work_item_id = $1', [t.id]);
      expect(row.rows[0].resolution_due_at).toBeNull();
      expect(row.rows[0].response_stage).toBe(3);
      // An old ticket from before SLAs: three weeks open, no SLA row.
      const old = await create({ subject: 'Old ticket', assigneeUserId: users.get('anika') });
      await db.pool.query('DELETE FROM ticket_sla WHERE work_item_id = $1', [old.id]);
      await db.pool.query('DELETE FROM ticket_sla_runs WHERE work_item_id = $1', [old.id]);
      await db.pool.query(
        "UPDATE work_items SET created_at = now() - interval '21 days' WHERE id = $1",
        [old.id],
      );
      await sweep.refresh(ORG);
      const after = await db.pool.query('SELECT * FROM ticket_sla WHERE work_item_id = $1', [
        old.id,
      ]);
      expect(after.rows[0].resolution_stage).toBe(3);
      await sweep.alert(ORG);
      expect(await notificationsFor('anika', old)).toEqual([]);
      const view = await get(old);
      expect(new Date(view.dueAt!).getTime()).toBeLessThan(Date.now());
    });
  });

  it('keeps one organisation’s SLA rows from another', async () => {
    const other = (
      await db.pool
        .query("INSERT INTO organisations (name, slug) VALUES ('Other', 'other') RETURNING id")
        .catch(() =>
          db.pool.query("INSERT INTO organisations (name) VALUES ('Other') RETURNING id"),
        )
    ).rows[0].id as string;
    const seen = await withOrganisation(db.appPool, other, async (client) => {
      const a = await client.query('SELECT count(*)::int AS n FROM ticket_sla');
      const b = await client.query('SELECT count(*)::int AS n FROM sla_targets');
      const c = await client.query('SELECT count(*)::int AS n FROM ticket_sla_runs');
      return [a.rows[0].n, b.rows[0].n, c.rows[0].n];
    });
    expect(seen).toEqual([0, 0, 0]);
  });
});
