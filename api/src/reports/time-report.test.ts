import ExcelJS from 'exceljs';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TicketView, TimeReport } from '@supportmain/shared';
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
import { csvField, entryTable, toCsv } from './time-report.service';

describe('CSV export', () => {
  it('quotes fields that need it and defuses spreadsheet formulas', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a, b')).toBe('"a, b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(csvField('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvField('-1+2')).toBe("'-1+2");
    expect(csvField(90)).toBe('90');
  });

  it('starts with a byte-order mark and a header, one line per entry', () => {
    const csv = toCsv([
      {
        date: '2026-12-01',
        start: '08:00',
        end: '09:30',
        minutes: 90,
        billable: true,
        onSite: true,
        agent: 'Anika van der Merwe',
        ticket: '261201-0001',
        subject: 'Server, slow',
        company: 'Acme',
        requester: 'Naledi',
        note: '',
      },
    ]);
    expect(csv.startsWith('﻿Date,Start,End,Minutes,Hours,Billable,Location,')).toBe(true);
    expect(csv.split('\r\n')[1]).toBe(
      '2026-12-01,08:00,09:30,90,1.50,Yes,On-site,Anika van der Merwe,261201-0001,"Server, slow",Acme,Naledi,,,,,,,,,,,,,',
    );
  });
});

describe('entries CSV % billable', () => {
  const base = {
    date: '2026-12-01',
    start: '08:00',
    end: '09:00',
    minutes: 60,
    onSite: false,
    agent: 'A',
    ticket: 'T',
    subject: 'S',
    company: 'C',
    requester: 'R',
    note: '',
    roundedMinutes: 60,
  };
  it('has the column, 100 for billable time and 0 for the rest', () => {
    const { header, lines } = entryTable([
      { ...base, billable: true },
      { ...base, billable: false },
    ]);
    const at = header.indexOf('% billable');
    expect(at).toBeGreaterThan(0);
    expect(lines.map((l) => l[at])).toEqual(['100', '0']);
  });
});

describe.skipIf(!testDatabaseUrl)('time report', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  let acme: string;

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

  async function report(who: string, query: string): Promise<TimeReport> {
    const res = await send(who, 'GET', `/reports/time?${query}`);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as TimeReport;
  }

  /** Logs time directly, as the person, between two South African times. */
  const logTime = (
    who: string,
    ticket: TicketView,
    start: string,
    end: string,
    billable = true,
    onSite = false,
  ) =>
    db.pool.query(
      `INSERT INTO time_entries (organisation_id, work_item_id, user_id, started_at, ended_at,
                                 billable, on_site)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [ORG, ticket.id, users.get(who), `${start}+02:00`, `${end}+02:00`, billable, onSite],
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

    const create = async (who: string, team: string, email: string) => {
      const res = await send(who, 'POST', '/tickets', {
        subject: `Work for ${email}`,
        requesterEmail: email,
        teamNodeId: nodes.get(team),
      });
      return (await res.json()) as TicketView;
    };
    const deskAcme = await create('anika', 'Service Desk', 'naledi@acme.co.za');
    const deskOther = await create('anika', 'Service Desk', 'someone@gmail.com');
    const field = await create('johan', 'Field Services', 'pieter@acme.co.za');

    // 23:30 on 30 November in South Africa is still November, though 1 December is close.
    await logTime('anika', deskAcme, '2026-11-30T23:00', '2026-11-30T23:30');
    // 00:30 on 1 December in South Africa is 30 November in UTC, but counts as December.
    await logTime('anika', deskAcme, '2026-12-01T00:30', '2026-12-01T01:30');
    await logTime('anika', deskOther, '2026-12-02T08:00', '2026-12-02T08:45', false);
    // Johan's field visit was on-site.
    await logTime('johan', field, '2026-12-03T09:00', '2026-12-03T11:00', true, true);
    // The last day of the period counts in full.
    await logTime('thabo', deskAcme, '2026-12-31T23:00', '2026-12-31T23:15');
    // Overnight: 22:00 on 4 December to 02:00 on 5 December is one entry of four hours.
    await logTime('johan', field, '2026-12-04T22:00', '2026-12-05T02:00');
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  const DECEMBER = 'from=2026-12-01&to=2026-12-31';

  it('totals time per customer for the period, in South African days', async () => {
    const r = await report('admin', DECEMBER);
    expect(
      r.rows.map((row) => [
        row.name,
        row.entries,
        row.minutes,
        row.billableMinutes,
        row.onSiteMinutes,
      ]),
    ).toEqual([
      ['Acme', 4, 435, 435, 120],
      ['No company', 1, 45, 0, 0],
    ]);
    expect(r.total).toMatchObject({
      entries: 5,
      minutes: 480,
      billableMinutes: 435,
      onSiteMinutes: 120,
      // Rounded to 15 minutes (nothing changes here), split by group, then weighted.
      roundedMinutes: 480,
      business: 165,
      afterHours: 315,
      sundayHoliday: 0,
      payMinutes: 165 + 315 * 1.5,
      // Billable time only: the 45 non-billable business minutes are left out.
      billedMinutes: 120 + 315 * 1.5,
    });
    const november = await report('admin', 'from=2026-11-30&to=2026-11-30');
    expect(november.total.minutes).toBe(30);
  });

  it('totals time per agent, and filters by company, person and billable', async () => {
    const r = await report('admin', `${DECEMBER}&groupBy=agent`);
    expect(r.rows.map((row) => [row.name, row.minutes])).toEqual([
      ['Johan Botha', 360],
      ['Anika van der Merwe', 105],
      ['Thabo Nkosi', 15],
    ]);
    expect((await report('admin', `${DECEMBER}&company=${acme}`)).total.minutes).toBe(435);
    expect((await report('admin', `${DECEMBER}&user=${users.get('anika')}`)).total.minutes).toBe(
      105,
    );
    expect((await report('admin', `${DECEMBER}&billable=false`)).total.minutes).toBe(45);
  });

  it('shows each person only the teams they can report on', async () => {
    expect((await report('lerato', DECEMBER)).total.minutes).toBe(480); // manager of Support
    expect((await report('thabo', DECEMBER)).total.minutes).toBe(120); // Service Desk only
    expect((await send('anika', 'GET', `/reports/time?${DECEMBER}`)).status).toBe(403);
  });

  it('refuses a missing, backwards or overlong period', async () => {
    for (const query of [
      '',
      'from=2026-12-31&to=2026-12-01',
      'from=2025-01-01&to=2026-12-31',
      `${DECEMBER}&groupBy=colour`,
    ]) {
      expect((await send('admin', 'GET', `/reports/time?${query}`)).status, query).toBe(400);
    }
  });

  it('exports the entries as CSV, in South African time, and records the export', async () => {
    const res = await send('admin', 'GET', `/reports/time/export?${DECEMBER}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="time-report.csv"');
    const lines = (await res.text()).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(6);
    expect(lines.find((l) => l.startsWith('2026-12-04'))).toMatch(
      /^2026-12-04,22:00,2026-12-05 02:00,240,4\.00,Yes,Remote,Johan Botha,/,
    );
    expect(lines[1]).toMatch(
      /^2026-12-01,00:30,01:30,60,1\.00,Yes,Remote,Anika van der Merwe,\d{6}-0001,/,
    );
    expect(lines[5]).toMatch(/^2026-12-31,23:00,23:15,15,0\.25,Yes,Remote,Thabo Nkosi,/);
    const { rows } = await db.pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'time_report.exported'",
    );
    expect(rows[0].n).toBe(1);
  });

  it('exports the entries as an Excel file with the currency in the headings', async () => {
    const res = await send('admin', 'GET', `/reports/time/export?${DECEMBER}&format=xlsx`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="time-report.xlsx"');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await res.arrayBuffer());
    const sheet = book.getWorksheet('Time report')!;
    const header = (sheet.getRow(1).values as string[]).join('|');
    expect(header).toMatch(/Amount \(ZAR\)/);
    expect(header).toMatch(/Billed hours\*/);
    expect(typeof sheet.getRow(2).getCell(4).value).toBe('number');
  });

  it('leaves out time on cancelled tickets', async () => {
    const res = await send('anika', 'POST', '/tickets', {
      subject: 'Logged twice by mistake',
      requesterEmail: 'naledi@acme.co.za',
      teamNodeId: nodes.get('Service Desk'),
    });
    const ticket = (await res.json()) as TicketView;
    await logTime('anika', ticket, '2026-10-05T09:00', '2026-10-05T10:00');
    const october = 'from=2026-10-01&to=2026-10-31';
    expect((await report('admin', october)).total.minutes).toBe(60);
    const cancel = await send('anika', 'POST', `/tickets/${ticket.reference}/cancel`);
    expect(cancel.status).toBe(200);
    expect((await report('admin', october)).total.minutes).toBe(0);
  });

  it('gives a timesheet with days, groups and weighted hours, and exports it', async () => {
    const own = await send('johan', 'GET', `/timesheets?${DECEMBER}`);
    expect(own.status, await own.clone().text()).toBe(200);
    const sheet = (await own.json()) as import('@supportmain/shared').TimesheetView;
    expect(sheet.user.displayName).toBe('Johan Botha');
    expect(sheet.total.rawMinutes).toBe(360);
    expect(sheet.total.business).toBe(120);
    expect(sheet.total.afterHours).toBe(240);
    expect(sheet.total.payMinutes).toBe(120 + 240 * 1.5);
    expect(sheet.days.map((d) => d.date)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05']);
    // The overnight entry belongs to the day it started.
    expect(sheet.days[1]!.afterHours).toBe(120);

    // One row per stretch: the overnight entry is cut at midnight and each row has its group.
    expect(sheet.entries.map((e) => [e.date, e.start, e.end, e.group, e.roundedMinutes])).toEqual([
      ['2026-12-03', '09:00', '11:00', 'business', 120],
      ['2026-12-04', '22:00', '00:00', 'afterHours', 120],
      ['2026-12-05', '00:00', '02:00', 'afterHours', 120],
    ]);
    const csv = await send('johan', 'GET', `/timesheets/export?${DECEMBER}`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect((await csv.text()).split('\r\n').filter(Boolean)).toHaveLength(5); // header, 3 stretches, total
    const xlsx = await send('johan', 'GET', `/timesheets/export?${DECEMBER}&format=xlsx`);
    expect(xlsx.status).toBe(200);
    const bytes = Buffer.from(await xlsx.arrayBuffer());
    expect(bytes.subarray(0, 2).toString()).toBe('PK');
  });

  it('shows a colleague’s timesheet only with reporting rights, and audits it', async () => {
    const mine = `${DECEMBER}&user=${users.get('anika')}`;
    // Anika is a member without reporting rights: only her own.
    expect(
      (
        await send(
          'anika',
          'GET',
          `/timesheets?from=2026-12-01&to=2026-12-31&user=${users.get('johan')}`,
        )
      ).status,
    ).toBe(403);
    expect((await send('anika', 'GET', `/timesheets?${mine}`)).status).toBe(200);
    // The manager of Support may read Johan's.
    const res = await send(
      'lerato',
      'GET',
      `/timesheets?from=2026-12-01&to=2026-12-31&user=${users.get('johan')}`,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { total: { rawMinutes: number } }).total.rawMinutes).toBe(360);
    const { rows } = await db.pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'timesheet.viewed'",
    );
    expect(rows[0].n).toBeGreaterThan(0);
  });

  it('lets admins set multipliers and rounding, and managers (not members) edit holidays', async () => {
    const put = (who: string, body: unknown) => send(who, 'PUT', '/timesheets/settings', body);
    const groups = {
      business: { pay: 1, bill: 1 },
      afterHours: { pay: 1.5, bill: 2 },
      sundayHoliday: { pay: 2, bill: 3 },
    };
    expect((await put('lerato', { roundingMinutes: 30, groups })).status).toBe(403);
    expect((await put('admin', { roundingMinutes: 0, groups })).status).toBe(400);
    expect(
      (
        await put('admin', {
          roundingMinutes: 30,
          pricePerKmCents: 0,
          blockWarnPercent: 20,
          currency: 'ZAR',
          groups,
          // Dated back to before the work, so it applies to it.
          effectiveFrom: '2000-01-01',
        })
      ).status,
    ).toBe(200);
    const sheet = (await (
      await send('johan', 'GET', `/timesheets?${DECEMBER}`)
    ).json()) as import('@supportmain/shared').TimesheetView;
    expect(sheet.settings.roundingMinutes).toBe(30);
    expect(sheet.total.billedMinutes).toBe(120 + 240 * 2);
    // Put the defaults back for the tests that follow.
    await put('admin', {
      roundingMinutes: 15,
      groups: {
        business: { pay: 1, bill: 1 },
        afterHours: { pay: 1.5, bill: 1.5 },
        sundayHoliday: { pay: 2, bill: 2 },
      },
    });

    expect(
      (
        await send('anika', 'POST', '/timesheets/holidays', {
          date: '2026-12-17',
          name: 'Declared day',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send('lerato', 'POST', '/timesheets/holidays', {
          date: '2026-12-17',
          name: 'Declared day',
        })
      ).status,
    ).toBe(204);
    // Johan's Thursday 3 December entry is unaffected; a new day counts as a holiday now.
    const after = (await (
      await send('lerato', 'GET', '/timesheets/holidays?year=2026')
    ).json()) as {
      holidays: { date: string; source: string; removed: boolean }[];
    };
    expect(after.holidays.find((h) => h.date === '2026-12-17')?.source).toBe('added');
    // Switching a built-in day off, then on again.
    expect((await send('lerato', 'DELETE', '/timesheets/holidays/2026-12-25')).status).toBe(204);
    const off = (await (
      await send('lerato', 'GET', '/timesheets/holidays?year=2026')
    ).json()) as typeof after;
    expect(off.holidays.find((h) => h.date === '2026-12-25')?.removed).toBe(true);
    expect((await send('lerato', 'POST', '/timesheets/holidays/2026-12-25/restore')).status).toBe(
      204,
    );
    // Importing a calendar skips days already counted.
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'DTSTART;VALUE=DATE:20261224',
      'SUMMARY:Company day',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'DTSTART;VALUE=DATE:20261225',
      'SUMMARY:Christmas',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const imported = await send('lerato', 'POST', '/timesheets/holidays/import', { ics });
    expect(await imported.json()).toEqual({ added: 1, skipped: 1 });
    // The built-in list can be switched off altogether.
    expect(
      (await send('lerato', 'PUT', '/timesheets/holidays/za', { enabled: false })).status,
    ).toBe(204);
    const za = (await (await send('lerato', 'GET', '/timesheets/holidays?year=2026')).json()) as {
      zaHolidays: boolean;
    };
    expect(za.zaHolidays).toBe(false);
    await send('lerato', 'PUT', '/timesheets/holidays/za', { enabled: true });
  });

  it("keeps one organisation from reading or writing another one's time settings and holidays", async () => {
    const other = (
      await db.pool.query(
        "INSERT INTO organisations (name, slug) VALUES ('Other', 'other') RETURNING id",
      )
    ).rows[0].id as string;
    await db.pool.query(
      'INSERT INTO time_settings (organisation_id, rounding_minutes) VALUES ($1, 60)',
      [other],
    );
    await db.pool.query(
      "INSERT INTO holiday_edits (organisation_id, date, kind, name) VALUES ($1, '2026-12-17', 'added', 'Theirs')",
      [other],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      expect(
        (await client.query('SELECT 1 FROM time_settings WHERE organisation_id = $1', [other]))
          .rows,
      ).toEqual([]);
      expect(
        (await client.query('SELECT 1 FROM holiday_edits WHERE organisation_id = $1', [other]))
          .rows,
      ).toEqual([]);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO holiday_edits (organisation_id, date, kind, name) VALUES ($1, '2026-12-18', 'added', 'x')",
          [other],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(
        client.query('INSERT INTO time_settings (organisation_id) VALUES ($1)', [other]),
      ).rejects.toThrow(/row-level security/);
    });
  });
});
