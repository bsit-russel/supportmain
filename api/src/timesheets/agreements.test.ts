import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  AgreementView,
  TicketView,
  TimeDefaults,
  TimeEntryView,
  TimeReport,
  TimeSettingsView,
  TimesheetView,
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
import { toCsv, toCustomerCsv, type TimeExportRow } from '../reports/time-report.service';
import { blockExpiry, freezeClosedMonths } from './blocks';
import { travelValue } from '../tickets/time.service';

/** The most recent Sunday that is at least two days ago, as a date string. */
function lastSunday(): string {
  const d = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  while (d.getUTCDay() !== 0) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

describe('travel kilometres', () => {
  it('keeps one decimal and drops empty, zero and bad values', () => {
    expect(travelValue(12.34)).toBe(12.3);
    expect(travelValue(0)).toBeNull();
    expect(travelValue(-5)).toBeNull();
    expect(travelValue(null)).toBeNull();
    expect(travelValue(Number.NaN)).toBeNull();
    expect(travelValue(99999)).toBe(2000);
  });
});

describe('block expiry', () => {
  it('lasts to the end of the last valid month, counting the month bought', () => {
    expect(blockExpiry('2026-12-05', 1)).toBe('2026-12-31');
    expect(blockExpiry('2026-12-05', 2)).toBe('2027-01-31');
    expect(blockExpiry('2026-01-31', 2)).toBe('2026-02-28');
    expect(blockExpiry('2026-11-30', 3)).toBe('2027-01-31');
    expect(blockExpiry('2026-12-05', null)).toBeNull();
  });
});

describe('CSV amounts', () => {
  const row: TimeExportRow = {
    date: '2026-12-01',
    start: '08:00',
    end: '09:00',
    minutes: 60,
    billable: true,
    onSite: true,
    agent: 'A',
    ticket: 'T-1',
    subject: 'S',
    company: 'Acme',
    requester: 'R',
    note: 'internal',
    billedHours: 1,
    rateCents: 60000,
    amountCents: 60000,
    travelKm: 20,
    travelCents: 15000,
  };
  it('shows rate, amount and travel in the internal export', () => {
    expect(toCsv([row]).split('\r\n')[1]!.endsWith(',600.00,600.00,20.0,150.00')).toBe(true);
  });
  it('keeps notes out of the customer export and bills travel on covered time too', () => {
    const csv = toCustomerCsv([row, { ...row, billable: false, amountCents: 0, ticket: 'T-2' }]);
    expect(csv).not.toContain('internal');
    const lines = csv.split('\r\n');
    expect(lines[1]).toBe('2026-12-01,T-1,S,A,On-site,1.00,,600.00,20.0,150.00');
    expect(lines[2]).toBe('2026-12-01,T-2,S,A,On-site,0.00,,,20.0,150.00');
  });
});

describe.skipIf(!testDatabaseUrl)('agreements, blocks and travel', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  let acme: string;
  let ticket: TicketView;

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

  async function json<T>(res: Response, status = 200): Promise<T> {
    expect(res.status, await res.clone().text()).toBe(status);
    return (await res.json()) as T;
  }

  const agreement = (type: string, hourlyRateCents: number | null) =>
    send('admin', 'PUT', `/agreements/${acme}`, {
      type,
      hourlyRateCents,
      blockValidityMonths: 1,
      monthlyMinutes: null,
      monthlyFrom: null,
    });
  /** Forgets earlier tests' rates, so the next one set covers all work. */
  const freshRates = async () => {
    await db.pool.query('DELETE FROM company_rates');
    await db.pool.query('DELETE FROM time_rate_changes');
    await db.pool.query('UPDATE company_agreements SET hourly_rate_cents = NULL');
  };
  const defaults = () =>
    send('anika', 'GET', `/tickets/${ticket.reference}/time/defaults`).then((r) =>
      json<TimeDefaults>(r),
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
    ticket = await json<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Printer',
        requesterEmail: 'naledi@acme.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
      201,
    );
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('keeps rates and blocks to people who manage customers', async () => {
    expect((await send('anika', 'GET', `/agreements/${acme}`)).status).toBe(403);
    expect(
      (
        await send('anika', 'PUT', `/agreements/${acme}`, {
          type: 'managed',
          hourlyRateCents: 1,
          blockValidityMonths: 1,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send('anika', 'POST', `/agreements/${acme}/blocks`, {
          minutes: 60,
          purchasedOn: '2026-12-01',
        })
      ).status,
    ).toBe(403);
    const none = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    expect(none).toMatchObject({
      type: 'ad_hoc',
      hourlyRateCents: null,
      blocks: [],
      leftMinutes: 0,
    });
    expect((await send('admin', 'GET', `/agreements/${ticket.id}`)).status).toBe(404);
    expect(
      (
        await send('admin', 'PUT', `/agreements/${acme}`, {
          type: 'gold',
          hourlyRateCents: 1,
          blockValidityMonths: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send('admin', 'PUT', `/agreements/${acme}`, {
          type: 'managed',
          hourlyRateCents: -1,
          blockValidityMonths: 1,
        })
      ).status,
    ).toBe(400);
  });

  it('starts time as billable by agreement: ad hoc yes, managed no, blocks until used up', async () => {
    expect(await defaults()).toEqual({
      billable: true,
      agreement: 'ad_hoc',
    });
    await json(await agreement('managed', 50000));
    expect(await defaults()).toEqual({ billable: false, agreement: 'managed' });
    // An agent may still tick billable by hand.
    const start = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const at = (m: number) => new Date(start.getTime() + m * 60000).toISOString();
    const hand = await json<TimeEntryView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
        startedAt: at(0),
        endedAt: at(30),
        billable: true,
      }),
      201,
    );
    expect(hand).toMatchObject({ billable: true });
    await db.pool.query('DELETE FROM time_entries');
  });

  it('draws block hours down by weighted billed hours, oldest first, and charges the rest', async () => {
    await freshRates();
    await json(await agreement('block_hours', 60000));
    // Block-hours time starts as billable: it is billed against the blocks first.
    expect(await defaults()).toEqual({ billable: true, agreement: 'block_hours' });
    const block = await json<AgreementView>(
      await send('admin', 'POST', `/agreements/${acme}/blocks`, {
        minutes: 600,
        purchasedOn: lastSunday(),
        note: '10 hours',
      }),
      201,
    );
    expect(block).toMatchObject({
      purchasedMinutes: 600,
      usedMinutes: 0,
      leftMinutes: 600,
      status: null,
    });

    // Two hours on a Sunday at 2x take four hours off the block.
    const sunday = lastSunday();
    const log = (from: string, to: string) =>
      send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
        startedAt: `${sunday}T${from}:00Z`,
        endedAt: `${sunday}T${to}:00Z`,
      }).then((r) => json<TimeEntryView>(r, 201));
    expect(await log('08:00', '10:00')).toMatchObject({ billable: true });
    let a = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    expect(a).toMatchObject({ usedMinutes: 240, leftMinutes: 360, status: null });
    await log('11:00', '12:00');
    a = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    expect(a).toMatchObject({ usedMinutes: 360, leftMinutes: 240, status: null });
    let list = await json<{ id: string; blockStatus: string | null }[]>(
      await send('anika', 'GET', '/customers'),
    );
    expect(list.find((c) => c.id === acme)!.blockStatus).toBeNull();

    // Two more Sunday hours, earlier in the day, so they are drawn first (240 billed minutes).
    await log('03:00', '05:00');
    a = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    expect(a).toMatchObject({ usedMinutes: 600, leftMinutes: 0, status: 'used_up' });
    // One more hour of overage: the balance goes negative and the customer shows used up.
    await log('13:00', '14:00');
    a = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    expect(a).toMatchObject({ usedMinutes: 600, leftMinutes: 0, status: 'used_up' });
    list = await json(await send('anika', 'GET', '/customers'));
    expect(list.find((c) => c.id === acme)!.blockStatus).toBe('used_up');
    const detail = await json<{ blockStatus: string | null }>(
      await send('anika', 'GET', `/customers/${acme}`),
    );
    expect(detail.blockStatus).toBe('used_up');
    // (Billed hours in the report are net of the block: 720 - 600 = 120.)
    // Still billable, and the report splits it: 10 billed hours from the block (600 minutes),
    // the last 2 charged at R600 an hour.
    const r = await json<TimeReport>(
      await send('admin', 'GET', `/reports/time?from=${sunday}&to=${sunday}`),
    );
    expect(r.total).toMatchObject({ billedMinutes: 120, blockMinutes: 600, amountCents: 120000 });

    // Removing the block is audited and the balance follows.
    const removed = await json<AgreementView>(
      await send('admin', 'DELETE', `/agreements/${acme}/blocks/${block.blocks[0]!.id}`),
    );
    expect(removed.purchasedMinutes).toBe(0);
    expect(
      (await send('admin', 'DELETE', `/agreements/${acme}/blocks/${block.blocks[0]!.id}`)).status,
    ).toBe(404);
    const audit = await db.pool.query(
      "SELECT action FROM audit_events WHERE action LIKE 'agreement.%' ORDER BY occurred_at",
    );
    expect(audit.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'agreement.changed',
        'agreement.block_added',
        'agreement.block_removed',
      ]),
    );
  });

  it('prices time at the hourly rate and travel at the price per km in the time report', async () => {
    await db.pool.query('DELETE FROM time_entries');
    await freshRates();
    await json(await agreement('ad_hoc', 60000));
    const settings = await json<{ roundingMinutes: number; groups: unknown }>(
      await send('admin', 'GET', '/timesheets/settings'),
    );
    await send('admin', 'PUT', '/timesheets/settings', {
      roundingMinutes: settings.roundingMinutes,
      pricePerKmCents: 750,
      blockWarnPercent: 20,
      currency: 'USD',
      groups: {
        business: { pay: 1, bill: 1 },
        afterHours: { pay: 1.5, bill: 1.5 },
        sundayHoliday: { pay: 2, bill: 2 },
      },
    }).then((r) => expect(r.status).toBe(200));
    const sunday = lastSunday();
    // 2h on a Sunday at 2x = 4 billed hours = R2 400; 40 km at R7.50 = R300.
    const e = await json<TimeEntryView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
        startedAt: `${sunday}T08:00:00Z`,
        endedAt: `${sunday}T10:00:00Z`,
        onSite: true,
        travelKm: 40.04,
      }),
      201,
    );
    expect(e).toMatchObject({ billable: true, onSite: true, travelKm: 40 });
    // Travel is only kept for on-site work.
    const remote = await json<TimeEntryView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
        startedAt: `${sunday}T11:00:00Z`,
        endedAt: `${sunday}T11:30:00Z`,
        onSite: false,
        travelKm: 10,
      }),
      201,
    );
    expect(remote.travelKm).toBeNull();
    expect(
      (
        await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
          startedAt: `${sunday}T12:00:00Z`,
          endedAt: `${sunday}T12:15:00Z`,
          onSite: true,
          travelKm: 99999,
        })
      ).status,
    ).toBe(400);

    const r = await json<TimeReport>(
      await send('admin', 'GET', `/reports/time?from=${sunday}&to=${sunday}`),
    );
    // The 30 minutes remote: 0.5h x 2 = 1 billed hour = R600; plus the 2h entry = R2 400.
    expect(r.total).toMatchObject({
      amountCents: 240000 + 60000,
      travelKm: 40,
      travelCents: 30000,
    });
    const csv = await send('admin', 'GET', `/reports/time/export?from=${sunday}&to=${sunday}`).then(
      (x) => x.text(),
    );
    expect(csv).toContain(
      'From block hours,Hourly rate (USD),Amount (USD),Travel km,Travel amount (USD)',
    );
    expect(csv).toContain('600.00,2400.00,40.0,300.00');
    // The overtime report keeps only the stretches outside business hours: all of Sunday.
    const overtime = await json<TimesheetView>(
      await send('anika', 'GET', `/timesheets?from=${sunday}&to=${sunday}&overtime=true`),
    );
    expect(overtime.overtime).toBe(true);
    expect(overtime.entries.every((x) => x.group === 'sundayHoliday')).toBe(true);
    expect(overtime.total).toMatchObject({ business: 0, sundayHoliday: 150 });
    const normalSheet = await json<TimesheetView>(
      await send('anika', 'GET', `/timesheets?from=${sunday}&to=${sunday}`),
    );
    expect(normalSheet.overtime).toBe(false);
    // A team lead can report on the time but never sees rates, amounts or the price per km.
    const lead = await json<TimeReport>(
      await send('thabo', 'GET', `/reports/time?from=${sunday}&to=${sunday}`),
    );
    expect(lead.total).toMatchObject({ amountCents: 0, travelCents: 0, travelKm: 40 });
    const leadCsv = await send(
      'thabo',
      'GET',
      `/reports/time/export?from=${sunday}&to=${sunday}`,
    ).then((x) => x.text());
    expect(leadCsv).not.toContain('600.00');
    const leadSettings = await json<{ pricePerKmCents: number }>(
      await send('thabo', 'GET', '/timesheets/settings'),
    );
    expect(leadSettings.pricePerKmCents).toBe(0);
    // Clearing the rate applies from today: work already done keeps its price.
    await agreement('ad_hoc', null);
    const kept = await json<TimeReport>(
      await send('admin', 'GET', `/reports/time?from=${sunday}&to=${sunday}`),
    );
    expect(kept.total.amountCents).toBe(300000);
    // No rate set at all means no amount, though the hours are still counted.
    await db.pool.query('DELETE FROM company_rates');
    const none = await json<TimeReport>(
      await send('admin', 'GET', `/reports/time?from=${sunday}&to=${sunday}`),
    );
    expect(none.total.amountCents).toBe(0);
    expect(none.total.billedMinutes).toBe(300);
  });

  it('lets unused block hours roll over for the months set per customer, then expire', async () => {
    await db.pool.query('DELETE FROM company_blocks');
    await db.pool.query('DELETE FROM time_entries');
    // The organisation's clock (South Africa, UTC+2) decides which month it is.
    const now = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15))
      .toISOString()
      .slice(0, 10);
    const put = (months: number | null) =>
      send('admin', 'PUT', `/agreements/${acme}`, {
        type: 'block_hours',
        hourlyRateCents: 60000,
        blockValidityMonths: months,
        monthlyMinutes: null,
        monthlyFrom: null,
      }).then((r) => json<AgreementView>(r));
    await put(1);
    await json(
      await send('admin', 'POST', `/agreements/${acme}/blocks`, {
        minutes: 1200,
        purchasedOn: lastMonth,
      }),
      201,
    );
    // Valid for one month only: last month's block has expired and its hours are lost.
    let a = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    expect(a).toMatchObject({
      purchasedMinutes: 0,
      leftMinutes: 0,
      expiredMinutes: 1200,
      status: 'used_up',
    });
    expect(a.blocks[0]).toMatchObject({ expired: true, leftMinutes: 1200 });
    // Two months: the unused hours carry over into this month.
    a = await put(2);
    expect(a).toMatchObject({
      purchasedMinutes: 1200,
      leftMinutes: 1200,
      expiredMinutes: 0,
      status: null,
    });
    expect(a.blocks[0]!.expired).toBe(false);
    // Never expires.
    a = await put(null);
    expect(a.blocks[0]!.expiresOn).toBeNull();
    expect(
      (
        await send('admin', 'PUT', `/agreements/${acme}`, {
          type: 'managed',
          hourlyRateCents: null,
          blockValidityMonths: 0,
        })
      ).status,
    ).toBe(400);
  });

  it('freezes what a closed month was charged, so later block edits cannot change it', async () => {
    await freshRates();
    await db.pool.query('DELETE FROM company_blocks');
    await db.pool.query('DELETE FROM time_entries');
    await db.pool.query('DELETE FROM block_cover_frozen');
    const now = new Date(Date.now() + 2 * 60 * 60 * 1000);
    // A weekday, so the evening quarter hour below is after hours at 1.5x (22.5 minutes).
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 10));
    while ([0, 6].includes(at.getUTCDay())) at.setUTCDate(at.getUTCDate() + 1);
    const day = at.toISOString().slice(0, 10);
    await json(
      await send('admin', 'PUT', `/agreements/${acme}`, {
        type: 'block_hours',
        hourlyRateCents: 60000,
        blockValidityMonths: null,
        monthlyMinutes: null,
        monthlyFrom: null,
      }),
    );
    await json(
      await send('admin', 'POST', `/agreements/${acme}/blocks`, {
        minutes: 6000,
        purchasedOn: day,
      }),
      201,
    );
    await json(
      await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
        startedAt: `${day}T08:00:00Z`,
        endedAt: `${day}T09:00:00Z`,
      }),
      201,
    );
    const evening = await json<TimeEntryView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
        startedAt: `${day}T17:00:00Z`,
        endedAt: `${day}T17:15:00Z`,
      }),
      201,
    );
    const month = () =>
      send('admin', 'GET', `/reports/time?from=${day}&to=${day}`).then((r) => json<TimeReport>(r));
    const before = (await month()).total;
    expect(before.blockMinutes).toBeGreaterThan(0);
    const frozen = await withOrganisation(db.appPool, ORG, (c) => freezeClosedMonths(c, ORG));
    expect(frozen).toBe(2);
    // Nothing more to freeze the second time.
    expect(await withOrganisation(db.appPool, ORG, (c) => freezeClosedMonths(c, ORG))).toBe(0);
    // Swap the block for a tiny one: the closed month still shows what it was charged.
    const list = await json<AgreementView>(await send('admin', 'GET', `/agreements/${acme}`));
    await send('admin', 'DELETE', `/agreements/${acme}/blocks/${list.blocks[0]!.id}`);
    await json(
      await send('admin', 'POST', `/agreements/${acme}/blocks`, { minutes: 30, purchasedOn: day }),
      201,
    );
    const after = (await month()).total;
    expect(after.blockMinutes).toBe(before.blockMinutes);
    expect(after.billedMinutes).toBe(before.billedMinutes);
    expect(after.amountCents).toBe(before.amountCents);
    // Time in a closed month can't be changed or removed, but its note can.
    expect(
      (
        await send('anika', 'PATCH', `/tickets/${ticket.reference}/time/${evening.id}`, {
          endedAt: `${day}T17:45:00Z`,
        })
      ).status,
    ).toBe(409);
    expect(
      (await send('anika', 'DELETE', `/tickets/${ticket.reference}/time/${evening.id}`)).status,
    ).toBe(409);
    expect(
      (
        await send('anika', 'PATCH', `/tickets/${ticket.reference}/time/${evening.id}`, {
          note: 'Checked the backups',
        })
      ).status,
    ).toBe(200);
    // Moving the customer off block hours does not re-bill the closed month.
    await json(
      await send('admin', 'PUT', `/agreements/${acme}`, {
        type: 'ad_hoc',
        hourlyRateCents: 60000,
        blockValidityMonths: null,
        monthlyMinutes: null,
        monthlyFrom: null,
      }),
    );
    const adHoc = (await month()).total;
    expect(adHoc.blockMinutes).toBe(before.blockMinutes);
    expect(adHoc.billedMinutes).toBe(before.billedMinutes);
  });

  it('adds a block by itself every month from the start month, with the same rollover', async () => {
    await db.pool.query('DELETE FROM company_blocks');
    await db.pool.query('DELETE FROM time_entries');
    // The organisation's clock (South Africa, UTC+2) decides which month it is.
    const now = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const first = (back: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
        .toISOString()
        .slice(0, 10);
    const put = (months: number, from: string | null, minutes: number | null = 600) =>
      send('admin', 'PUT', `/agreements/${acme}`, {
        type: 'block_hours',
        hourlyRateCents: 60000,
        blockValidityMonths: months,
        monthlyMinutes: from ? minutes : null,
        monthlyFrom: from,
      });
    // 10 hours a month for three months (two months ago, last month, this month), each valid
    // for three months: all 30 hours are there.
    let a = await json<AgreementView>(await put(3, first(2)));
    expect(a.blocks.map((b) => [b.purchasedOn, b.automatic, b.expired])).toEqual([
      [first(0), true, false],
      [first(1), true, false],
      [first(2), true, false],
    ]);
    expect(a).toMatchObject({ purchasedMinutes: 1800, leftMinutes: 1800, monthlyMinutes: 600 });
    // Valid for one month only: the two older allowances have expired unused.
    a = await json<AgreementView>(await put(1, first(2)));
    expect(a).toMatchObject({ purchasedMinutes: 600, leftMinutes: 600, expiredMinutes: 1200 });
    // Bought blocks and the allowance add together, and the allowance can't start in half.
    expect((await put(3, first(0), null)).status).toBe(400);
    a = await json<AgreementView>(await put(3, null));
    expect(a.blocks).toEqual([]);
  });

  it('dates rate, multiplier and km price changes, so earlier work keeps the old ones', async () => {
    await db.pool.query('DELETE FROM company_blocks');
    await db.pool.query('DELETE FROM time_entries');
    await db.pool.query('DELETE FROM company_rates');
    await db.pool.query('DELETE FROM time_rate_changes');
    await db.pool.query('UPDATE company_agreements SET hourly_rate_cents = NULL');
    // The first rate ever covers all past work.
    await json(await agreement('ad_hoc', 60000));
    const later = lastSunday();
    const earlier = new Date(Date.parse(`${later}T00:00:00Z`) - 7 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    for (const day of [earlier, later]) {
      await json(
        await send('anika', 'POST', `/tickets/${ticket.reference}/time`, {
          startedAt: `${day}T08:00:00Z`,
          endedAt: `${day}T09:00:00Z`,
          onSite: true,
          travelKm: 10,
        }),
        201,
      );
    }
    const report = async () =>
      (
        await json<TimeReport>(
          await send('admin', 'GET', `/reports/time?from=${earlier}&to=${later}`),
        )
      ).total;
    expect(await report()).toMatchObject({
      billedMinutes: 240,
      amountCents: 240000,
      travelCents: 15000,
    });

    // A new rate from the later Sunday.
    let view = await json<AgreementView>(
      await send('admin', 'PUT', `/agreements/${acme}`, {
        type: 'ad_hoc',
        hourlyRateCents: 90000,
        blockValidityMonths: 1,
        monthlyMinutes: null,
        monthlyFrom: null,
        rateFrom: later,
      }),
    );
    expect(view.hourlyRateCents).toBe(90000);
    expect(view.rateChanges).toEqual([{ from: later, hourlyRateCents: 90000, previous: 60000 }]);
    expect((await report()).amountCents).toBe(120000 + 180000);

    // A new Sunday multiplier and km price from the same day.
    const save = (body: object) =>
      send('admin', 'PUT', '/timesheets/settings', {
        roundingMinutes: 15,
        pricePerKmCents: 1000,
        blockWarnPercent: 20,
        currency: 'USD',
        groups: {
          business: { pay: 1, bill: 1 },
          afterHours: { pay: 1.5, bill: 1.5 },
          sundayHoliday: { pay: 2, bill: 3 },
        },
        ...body,
      }).then((r) => json<TimeSettingsView>(r));
    const saved = await save({ effectiveFrom: later });
    expect(saved.changes).toEqual(
      expect.arrayContaining([
        { field: 'sunday_holiday_bill', from: later, value: 300, previous: 200 },
        { field: 'price_per_km_cents', from: later, value: 1000, previous: 750 },
      ]),
    );
    expect(await report()).toMatchObject({
      billedMinutes: 120 + 180,
      amountCents: 120000 + 270000,
      travelCents: 7500 + 10000,
    });

    // Taking the changes back restores the old figures.
    view = await json<AgreementView>(
      await send('admin', 'DELETE', `/agreements/${acme}/rates/${later}`),
    );
    expect(view).toMatchObject({ hourlyRateCents: 60000, rateChanges: [] });
    for (const field of ['sunday_holiday_bill', 'price_per_km_cents']) {
      await json(await send('admin', 'DELETE', `/timesheets/settings/changes/${field}/${later}`));
    }
    expect(await report()).toMatchObject({
      billedMinutes: 240,
      amountCents: 240000,
      travelCents: 15000,
    });
    expect((await send('admin', 'DELETE', `/agreements/${acme}/rates/${later}`)).status).toBe(404);
    expect(
      (await send('thabo', 'DELETE', `/timesheets/settings/changes/business_pay/${later}`)).status,
    ).toBe(403);
  });

  it('stores a planned return to today’s value, and leaves unsent values alone', async () => {
    await freshRates();
    await json(await agreement('ad_hoc', 60000));
    const put = (body: object) =>
      send('admin', 'PUT', `/agreements/${acme}`, {
        type: 'ad_hoc',
        blockValidityMonths: 1,
        monthlyMinutes: null,
        monthlyFrom: null,
        ...body,
      }).then((r) => json<AgreementView>(r));
    await put({ hourlyRateCents: 70000, rateFrom: '2098-01-01' });
    // Today's rate is still 60000, but from February 2098 it has to come back from 70000.
    let view = await put({ hourlyRateCents: 60000, rateFrom: '2098-02-01' });
    expect(view.rateChanges.map((c) => c.from)).toEqual(['2098-02-01', '2098-01-01']);
    // Saving something else without the rate changes nothing about it.
    view = await put({ blockValidityMonths: 3 });
    expect(view.hourlyRateCents).toBe(60000);
    expect(view.rateChanges).toHaveLength(2);

    const settings = (body: object) =>
      send('admin', 'PUT', '/timesheets/settings', {
        blockWarnPercent: 20,
        currency: 'ZAR',
        ...body,
      }).then((r) => json<TimeSettingsView>(r));
    await settings({ effectiveFrom: '2098-01-01', groups: { business: { bill: 2 } } });
    const after = await settings({ blockWarnPercent: 25 });
    expect(after.changes).toEqual([
      { field: 'business_bill', from: '2098-01-01', value: 200, previous: 100 },
    ]);
    expect(after.groups.find((g) => g.key === 'business')).toMatchObject({ pay: 1, bill: 1 });
    const bad = await send('admin', 'PUT', '/timesheets/settings', {
      blockWarnPercent: 20,
      currency: 'ZAR',
      effectiveFrom: '2026-13-01',
    });
    expect(bad.status).toBe(400);
    await freshRates();
  });

  it("keeps one organisation from reading or writing another one's agreements and blocks", async () => {
    const other = (
      await db.pool.query(
        "INSERT INTO organisations (name, slug) VALUES ('Other', 'other2') RETURNING id",
      )
    ).rows[0].id as string;
    const company = (
      await db.pool.query(
        "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Theirs') RETURNING id",
        [other],
      )
    ).rows[0].id as string;
    await db.pool.query(
      "INSERT INTO company_agreements (organisation_id, company_id, type) VALUES ($1, $2, 'managed')",
      [other, company],
    );
    await db.pool.query(
      "INSERT INTO company_blocks (organisation_id, company_id, minutes, purchased_on) VALUES ($1, $2, 60, '2026-12-01')",
      [other, company],
    );
    await db.pool.query(
      "INSERT INTO company_rates (organisation_id, company_id, effective_from) VALUES ($1, $2, '2026-12-01')",
      [other, company],
    );
    await db.pool.query(
      "INSERT INTO time_rate_changes (organisation_id, field, effective_from, value) VALUES ($1, 'business_pay', '2026-12-01', 100)",
      [other],
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      for (const t of [
        'company_agreements',
        'company_blocks',
        'company_rates',
        'time_rate_changes',
      ]) {
        expect(
          (await client.query(`SELECT 1 FROM ${t} WHERE organisation_id = $1`, [other])).rows,
        ).toEqual([]);
      }
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO company_blocks (organisation_id, company_id, minutes, purchased_on) VALUES ($1, $2, 60, '2026-12-01')",
          [other, company],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(
        client.query(
          "INSERT INTO company_agreements (organisation_id, company_id, type) VALUES ($1, $2, 'managed')",
          [other, company],
        ),
      ).rejects.toThrow(/row-level security/);
    });
  });
});
