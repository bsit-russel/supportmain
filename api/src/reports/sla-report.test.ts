import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { SlaReport, TicketView } from '@supportmain/shared';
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
import { breachTable, buildSlaReport, summaryTable, type SlaRow } from './sla-report.service';

const MIN = 60_000;

const row = (over: Partial<SlaRow>): SlaRow => ({
  id: 'x',
  ticket: '261201-0001',
  subject: 'Subject',
  companyId: 'c1',
  company: 'Acme',
  priority: 'medium',
  teamId: 't1',
  team: 'Service Desk',
  assignee: 'Anika',
  responseTarget: 60,
  resolutionTarget: 480,
  response: 'met',
  resolution: 'met',
  responseDone: true,
  resolutionDone: true,
  responseUsedMs: 30 * MIN,
  resolutionUsedMs: 200 * MIN,
  ...over,
});

describe('buildSlaReport', () => {
  const rows: SlaRow[] = [
    row({ id: 'a' }),
    row({
      id: 'b',
      priority: 'urgent',
      response: 'breached',
      responseUsedMs: 90 * MIN,
      resolution: 'breached',
      resolutionUsedMs: 500 * MIN,
    }),
    // Still open: response overdue, no verdict on resolution, so not counted in averages.
    row({
      id: 'c',
      companyId: null,
      company: 'No company',
      teamId: null,
      team: 'No team',
      response: 'breached',
      responseDone: false,
      responseUsedMs: 70 * MIN,
      resolution: 'pending',
      resolutionDone: false,
    }),
  ];
  const report = buildSlaReport(rows, '2026-12-01', '2026-12-31');

  it('counts met, breached and pending for each clock', () => {
    expect(report.total.tickets).toBe(3);
    expect(report.total.response).toEqual({ met: 1, breached: 2, pending: 0 });
    expect(report.total.resolution).toEqual({ met: 1, breached: 1, pending: 1 });
  });

  it('averages only finished clocks, in business minutes', () => {
    // Responses finished: 30 and 90 minutes. Resolutions finished: 200 and 500.
    expect(report.total.avgResponseMinutes).toBe(60);
    expect(report.total.avgResolutionMinutes).toBe(350);
  });

  it('groups by priority in order, and by customer and team with a bucket for none', () => {
    expect(report.byPriority.map((g) => [g.name, g.tickets])).toEqual([
      ['Urgent', 1],
      ['Medium', 2],
    ]);
    expect(report.byCustomer.map((g) => [g.name, g.tickets])).toEqual([
      ['Acme', 2],
      ['No company', 1],
    ]);
    expect(report.byTeam.map((g) => [g.name, g.tickets])).toEqual([
      ['Service Desk', 2],
      ['No team', 1],
    ]);
  });

  it('lists breached clocks, with how far over once finished', () => {
    expect(
      report.breaches.map((b) => [
        b.ticketId,
        b.clock,
        b.targetMinutes,
        b.usedMinutes,
        b.overByMinutes,
      ]),
    ).toEqual([
      ['b', 'response', 60, 90, 30],
      ['b', 'resolution', 480, 500, 20],
      ['c', 'response', 60, null, null],
    ]);
  });

  it('writes the tables with percentages of finished verdicts only', () => {
    const summary = summaryTable(report);
    expect(summary.lines[0]).toEqual([
      'Total',
      'All tickets',
      3,
      1,
      2,
      0,
      '33.3',
      1,
      1,
      1,
      '50.0',
      60,
      350,
    ]);
    expect(breachTable(report).lines.at(-1)).toContain('Yes');
  });

  it('is empty without tickets', () => {
    const empty = buildSlaReport([], '2026-12-01', '2026-12-31');
    expect(empty.total.tickets).toBe(0);
    expect(empty.total.avgResponseMinutes).toBeNull();
    expect(empty.breaches).toEqual([]);
  });
});

describe.skipIf(!testDatabaseUrl)('SLA report', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  let acme: string;
  const ids = {} as Record<'deskAcme' | 'deskOther' | 'field', string>;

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

  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const PERIOD = () => `from=${day(-2)}&to=${day(2)}`;

  async function report(who: string, query: string): Promise<SlaReport> {
    const res = await send(who, 'GET', `/reports/sla?${query}`);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as SlaReport;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
    }
    acme = (
      await db.pool.query(
        "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id",
        [ORG],
      )
    ).rows[0].id;
    await db.pool.query(
      "INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, 'acme.co.za')",
      [ORG, acme],
    );
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();

    const create = async (who: string, team: string, email: string, priority = 'medium') => {
      const res = await send(who, 'POST', '/tickets', {
        subject: `SLA for ${email}`,
        requesterEmail: email,
        teamNodeId: nodes.get(team),
        priority,
      });
      expect(res.status, await res.clone().text()).toBe(201);
      return ((await res.json()) as TicketView).id;
    };
    ids.deskAcme = await create('anika', 'Service Desk', 'naledi@acme.co.za', 'high');
    ids.deskOther = await create('anika', 'Service Desk', 'someone@gmail.com');
    ids.field = await create('johan', 'Field Services', 'pieter@acme.co.za');

    // Finished verdicts, set directly: the clock maths has its own tests.
    await db.pool.query(
      `UPDATE ticket_sla SET response_breached = false, response_used_ms = $2,
              resolution_breached = true, resolution_used_ms = (resolution_minutes + 60) * 60000
       WHERE work_item_id = $1`,
      [ids.deskAcme, 30 * MIN],
    );
    // Still open and overdue: no verdict yet, but its due time has passed.
    await db.pool.query(
      `UPDATE ticket_sla SET response_due_at = now() - interval '1 hour', response_used_ms = $2
       WHERE work_item_id = $1`,
      [ids.field, 75 * MIN],
    );
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('counts tickets created in the period, by clock verdict', async () => {
    const r = await report('admin', PERIOD());
    expect(r.total.tickets).toBe(3);
    expect(r.total.response).toEqual({ met: 1, breached: 1, pending: 1 });
    expect(r.total.resolution).toMatchObject({ met: 0, breached: 1 });
    expect(r.byPriority.map((g) => [g.name, g.tickets])).toEqual([
      ['High', 1],
      ['Medium', 2],
    ]);
    expect(r.byCustomer.map((g) => [g.name, g.tickets])).toEqual([
      ['Acme', 2],
      ['No company', 1],
    ]);
    expect(r.byTeam.map((g) => g.name).sort()).toEqual(['Field Services', 'Service Desk']);
  });

  it('lists the breaches with the ticket, and how far over', async () => {
    const r = await report('admin', PERIOD());
    const finished = r.breaches.find((b) => b.ticketId === ids.deskAcme)!;
    expect(finished).toMatchObject({
      clock: 'resolution',
      usedMinutes: finished.targetMinutes + 60,
      overByMinutes: 60,
    });
    expect(finished.ticket).toMatch(/^\d{6}-\d{4}$/);
    expect(finished.assignee).toBe('Unassigned');
    const open = r.breaches.find((b) => b.ticketId === ids.field)!;
    expect(open).toMatchObject({ clock: 'response', usedMinutes: null, overByMinutes: null });
  });

  it('filters by customer, priority, and a team with everything below it', async () => {
    expect((await report('admin', `${PERIOD()}&company=${acme}`)).total.tickets).toBe(2);
    expect((await report('admin', `${PERIOD()}&priority=high`)).total.tickets).toBe(1);
    expect(
      (await report('admin', `${PERIOD()}&team=${nodes.get('Field Services')}`)).total.tickets,
    ).toBe(1);
    expect((await report('admin', `${PERIOD()}&team=${nodes.get('Support')}`)).total.tickets).toBe(
      3,
    );
    expect((await report('admin', `${PERIOD()}&team=${nodes.get('Projects')}`)).total.tickets).toBe(
      0,
    );
    // Outside the period nothing is counted.
    expect((await report('admin', `from=${day(-30)}&to=${day(-20)}`)).total.tickets).toBe(0);
  });

  it('only shows people the teams they can report on', async () => {
    expect((await report('priya', PERIOD())).total.tickets).toBe(1);
    expect((await report('lerato', PERIOD())).total.tickets).toBe(3);
    // Members hold no reports.view.
    expect((await send('anika', 'GET', `/reports/sla?${PERIOD()}`)).status).toBe(403);
    expect((await send('anika', 'GET', `/reports/sla/export?${PERIOD()}`)).status).toBe(403);
  });

  it('rejects bad periods and writes CSV and Excel', async () => {
    expect((await send('admin', 'GET', '/reports/sla?from=2026-12-31&to=2026-12-01')).status).toBe(
      400,
    );
    expect((await send('admin', 'GET', '/reports/sla?from=2024-01-01&to=2026-12-01')).status).toBe(
      400,
    );
    for (const bad of ['from=2026-02-31&to=2026-03-01', 'from=abc&to=2026-03-01']) {
      expect((await send('admin', 'GET', `/reports/sla?${bad}`)).status, bad).toBe(400);
    }
    const csv = await (await send('admin', 'GET', `/reports/sla/export?${PERIOD()}`)).text();
    expect(csv.split('\r\n')[0]).toContain('Section,Name,Tickets,First response met,');
    expect(csv).toContain('Total,All tickets,3,');
    const breaches = await (
      await send('admin', 'GET', `/reports/sla/export?${PERIOD()}&part=breaches`)
    ).text();
    expect(breaches.split('\r\n')[0]).toContain(
      'Ticket,Subject,Customer,Priority,Team,Assignee,Clock,',
    );
    const xlsx = await send('admin', 'GET', `/reports/sla/export?${PERIOD()}&format=xlsx`);
    expect(xlsx.headers.get('content-type')).toContain('spreadsheetml');
    for (const action of ['sla_report.viewed', 'sla_report.exported']) {
      const audited = await db.pool.query('SELECT 1 FROM audit_events WHERE action = $1', [action]);
      expect(audited.rowCount, action).toBeGreaterThan(0);
    }
  });
});
