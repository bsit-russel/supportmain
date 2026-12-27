import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  FinanceAgreementInput,
  FinanceAgreementList,
  FinanceAgreementRow,
  VisibilitySettings,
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

describe.skipIf(!testDatabaseUrl)('agreements table (finance)', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const cookies = new Map<string, string>();
  let acme: string;
  let contact: string;
  let site: string;
  let department: string;
  let stranger: string;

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

  const input = (over: Partial<FinanceAgreementInput> = {}): FinanceAgreementInput => ({
    name: 'Managed support 2026',
    amountCents: 1_250_000,
    billingCycle: 'monthly',
    dateStart: '2026-01-15',
    dateEnd: null,
    cancelled: false,
    siteId: site,
    departmentId: department,
    subcontractor: ' Fibre Co ',
    territory: 'Gauteng',
    prorate: true,
    companyType: 'SMB',
    nextInvoiceOverride: null,
    ...over,
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    acme = (
      await db.pool.query(
        "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id",
        [ORG],
      )
    ).rows[0].id;
    stranger = (
      await db.pool.query(
        "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Zeta') RETURNING id",
        [ORG],
      )
    ).rows[0].id;
    contact = (
      await db.pool.query(
        `INSERT INTO requesters (organisation_id, email, display_name, company_id)
         VALUES ($1, 'naledi@acme.co.za', 'Naledi', $2) RETURNING id`,
        [ORG, acme],
      )
    ).rows[0].id;
    // The Contact column shows the customer's primary billing contact (set on the customer page).
    await db.pool.query('UPDATE companies SET billing_contact_id = $1 WHERE id = $2', [
      contact,
      acme,
    ]);
    site = (
      await db.pool.query(
        `INSERT INTO company_sites (organisation_id, company_id, name, address)
         VALUES ($1, $2, 'Head office', '1 Main Road') RETURNING id`,
        [ORG, acme],
      )
    ).rows[0].id;
    department = (await db.pool.query("SELECT id FROM tree_nodes WHERE name = 'Support'")).rows[0]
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
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('is open to super admins and managers by default, and nobody else', async () => {
    for (const who of ['admin', 'lerato', 'priya']) {
      const res = await send(who, 'GET', '/finance/agreements');
      expect(res.status, who).toBe(200);
    }
    // Coordinators, team leads and members hold customers.manage or reports.view at most, never Finance.
    for (const who of ['sipho', 'thabo', 'anika', 'johan']) {
      expect((await send(who, 'GET', '/finance/agreements')).status, who).toBe(403);
      expect((await send(who, 'GET', '/finance/agreements/export')).status, who).toBe(403);
      expect((await send(who, 'GET', `/finance/options/${acme}`)).status, who).toBe(403);
      expect((await send(who, 'PUT', `/finance/agreements/${acme}`, input())).status, who).toBe(
        403,
      );
    }
  });

  it('lists every customer, ad hoc until finance details are saved', async () => {
    const res = await send('lerato', 'GET', '/finance/agreements');
    const list = (await res.json()) as FinanceAgreementList;
    expect(list.canEdit).toBe(true);
    expect(list.currency).toBe('ZAR');
    expect(list.rows.map((r) => [r.companyName, r.type, r.status, r.sla])).toEqual([
      ['Acme', 'ad_hoc', null, 'default'],
      ['Zeta', 'ad_hoc', null, 'default'],
    ]);
  });

  it('saves finance details without touching the rate, type or blocks', async () => {
    await db.pool.query(
      `INSERT INTO company_agreements (organisation_id, company_id, type, hourly_rate_cents)
       VALUES ($1, $2, 'block_hours', 85000)`,
      [ORG, acme],
    );
    const res = await send('lerato', 'PUT', `/finance/agreements/${acme}`, input());
    expect(res.status, await res.clone().text()).toBe(200);
    const row = (await res.json()) as FinanceAgreementRow;
    expect(row).toMatchObject({
      companyName: 'Acme',
      type: 'block_hours',
      name: 'Managed support 2026',
      contactName: 'Naledi',
      amountCents: 1_250_000,
      billingCycle: 'monthly',
      siteName: 'Head office',
      departmentName: 'Support',
      subcontractor: 'Fibre Co',
      prorate: true,
      status: 'active',
    });
    expect(row.nextInvoiceOn).toMatch(/^\d{4}-\d{2}-15$/);
    const kept = await db.pool.query(
      'SELECT type, hourly_rate_cents FROM company_agreements WHERE company_id = $1',
      [acme],
    );
    expect(kept.rows[0]).toEqual({ type: 'block_hours', hourly_rate_cents: 85000 });
    // Saving again for a customer with no row creates one as ad hoc.
    const zeta = await send(
      'admin',
      'PUT',
      `/finance/agreements/${stranger}`,
      input({
        siteId: null,
        name: null,
        cancelled: true,
      }),
    );
    expect(((await zeta.json()) as FinanceAgreementRow).status).toBe('cancelled');
    const made = await db.pool.query('SELECT type FROM company_agreements WHERE company_id = $1', [
      stranger,
    ]);
    expect(made.rows[0].type).toBe('ad_hoc');
  });

  it('refuses a department that is not one of ours', async () => {
    const team = (await db.pool.query("SELECT id FROM tree_nodes WHERE name = 'Service Desk'"))
      .rows[0].id;
    expect(
      (await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ departmentId: team })))
        .status,
    ).toBe(400);
    expect(
      (await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ dateEnd: '2025-01-01' })))
        .status,
    ).toBe(400);
    expect(
      (await send('lerato', 'PUT', `/finance/agreements/${acme}`, { ...input(), extra: 1 })).status,
    ).toBe(400);
    // Impossible days are a 400, not a database error.
    for (const dateStart of ['abc', '2026-13-45', '2026-02-31', '0000-01-01']) {
      const res = await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ dateStart }));
      expect(res.status, dateStart).toBe(400);
    }
  });

  it('keeps the audit log free of the amounts and dates themselves', async () => {
    await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ amountCents: 987_654_321 }));
    const { rows } = await db.pool.query(
      "SELECT details::text AS details FROM audit_events WHERE action = 'finance.agreement_changed'",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.details).not.toContain('987654321');
      expect(r.details).not.toContain('Fibre Co');
    }
    expect(rows.some((r) => r.details.includes('amountCents'))).toBe(true);
    // Saving without a change leaves no entry.
    const before = (
      await db.pool.query(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'finance.agreement_changed'",
      )
    ).rows[0].n;
    await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ amountCents: 987_654_321 }));
    const after = (
      await db.pool.query(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'finance.agreement_changed'",
      )
    ).rows[0].n;
    expect(after).toBe(before);
  });

  it('still saves when the site was archived, and refuses archived customers', async () => {
    await send('lerato', 'PUT', `/finance/agreements/${acme}`, input());
    await db.pool.query('UPDATE company_sites SET archived_at = now() WHERE id = $1', [site]);
    const kept = await send(
      'lerato',
      'PUT',
      `/finance/agreements/${acme}`,
      input({ amountCents: 5 }),
    );
    expect(kept.status, await kept.clone().text()).toBe(200);
    // A new pick of an archived site is still refused.
    await db.pool.query('UPDATE company_agreements SET site_id = NULL WHERE company_id = $1', [
      acme,
    ]);
    expect((await send('lerato', 'PUT', `/finance/agreements/${acme}`, input())).status).toBe(400);
    await db.pool.query('UPDATE company_sites SET archived_at = NULL WHERE id = $1', [site]);
    await db.pool.query('UPDATE companies SET archived_at = now() WHERE id = $1', [stranger]);
    expect(
      (await send('lerato', 'PUT', `/finance/agreements/${stranger}`, input({ siteId: null })))
        .status,
    ).toBe(400);
    await db.pool.query('UPDATE companies SET archived_at = NULL WHERE id = $1', [stranger]);
  });

  it('lets a department that an agreement names be removed', async () => {
    const extra = (
      await db.pool.query(
        "INSERT INTO tree_nodes (organisation_id, kind, name, parent_id) VALUES ($1, 'department', 'Temp', NULL) RETURNING id",
        [ORG],
      )
    ).rows[0].id;
    await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ departmentId: extra }));
    const res = await send('admin', 'DELETE', `/admin/tree/${extra}`);
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const left = await db.pool.query(
      'SELECT department_node_id FROM company_agreements WHERE company_id = $1',
      [acme],
    );
    expect(left.rows[0].department_node_id).toBeNull();
  });

  it('exports what the screen shows, with a formula guard, and audits it', async () => {
    await send('lerato', 'PUT', `/finance/agreements/${acme}`, input({ name: '=cmd()' }));
    const csv = await (await send('lerato', 'GET', '/finance/agreements/export')).text();
    expect(csv.startsWith('Agreement Type,Agreement Name,Company Name,Contact,Amount (ZAR),')).toBe(
      true,
    );
    expect(csv).toContain("Block hours,'=cmd(),Acme,Naledi,12500.00,Monthly,2026-01-15");
    const xlsx = await send('lerato', 'GET', '/finance/agreements/export?format=xlsx');
    expect(xlsx.headers.get('content-type')).toContain('spreadsheetml');
    const actions = (
      await db.pool.query(
        "SELECT DISTINCT action FROM audit_events WHERE action LIKE 'finance.%' ORDER BY action",
      )
    ).rows.map((r) => r.action);
    expect(actions).toEqual(['finance.agreement_changed', 'finance.exported', 'finance.viewed']);
  });

  it('follows the groups ticked in Visibility', async () => {
    // Only super admins set it.
    const denied = await send('lerato', 'PUT', '/admin/visibility/finance', {
      view: ['lead'],
      edit: [],
    });
    expect(denied.status).toBe(403);
    // Change needs see.
    const bad = await send('admin', 'PUT', '/admin/visibility/finance', {
      view: ['coordinator'],
      edit: ['lead'],
    });
    expect(bad.status).toBe(400);
    const ok = await send('admin', 'PUT', '/admin/visibility/finance', {
      view: ['lead', 'coordinator'],
      edit: ['lead'],
    });
    expect(ok.status, await ok.clone().text()).toBe(200);
    const settings = (await ok.json()) as VisibilitySettings;
    expect(settings.financeViewGroups).toEqual(['lead', 'coordinator']);
    expect(settings.financeEditGroups).toEqual(['lead']);

    // Coordinators now see the table but can't change it; C-level and executives lost it.
    const list = await send('sipho', 'GET', '/finance/agreements');
    expect(list.status).toBe(200);
    expect(((await list.json()) as FinanceAgreementList).canEdit).toBe(false);
    expect((await send('sipho', 'GET', '/finance/agreements/export')).status).toBe(200);
    expect((await send('sipho', 'PUT', `/finance/agreements/${acme}`, input())).status).toBe(403);
    expect((await send('sipho', 'GET', `/finance/options/${acme}`)).status).toBe(403);
    expect((await send('lerato', 'PUT', `/finance/agreements/${acme}`, input())).status).toBe(200);
    // Super admins always may.
    expect((await send('admin', 'GET', '/finance/agreements')).status).toBe(200);
    // Team leads and members stay out.
    expect((await send('thabo', 'GET', '/finance/agreements')).status).toBe(403);
  });

  it('lists the choices for one customer', async () => {
    const res = await send('lerato', 'GET', `/finance/options/${acme}`);
    const options = (await res.json()) as {
      sites: { name: string }[];
      departments: { name: string }[];
    };
    expect(options.sites.map((c) => c.name)).toEqual(['Head office']);
    expect(options.departments.map((c) => c.name)).toEqual(['Projects', 'Support']);
  });
});
