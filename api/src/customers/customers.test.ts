import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CompanyDetail, CompanySummary, TicketPage } from '@supportmain/shared';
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

describe.skipIf(!testDatabaseUrl)('customers API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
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

  const createCompany = async (name: string) =>
    (await ok<{ id: string }>(await send('lerato', 'POST', '/customers', { name }))).id;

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
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('lets everyone who works tickets look, but only managers, coordinators and admins change', async () => {
    const acme = await createCompany('Acme');
    for (const who of ['anika', 'thabo', 'johan']) {
      // Members and team leads can view...
      expect((await send(who, 'GET', '/customers')).status).toBe(200);
      expect((await send(who, 'GET', `/customers/${acme}`)).status).toBe(200);
      // ...but not change anything.
      expect((await send(who, 'POST', '/customers', { name: 'Nope' })).status).toBe(403);
      expect((await send(who, 'PATCH', `/customers/${acme}`, { name: 'Nope' })).status).toBe(403);
      expect(
        (await send(who, 'POST', `/customers/${acme}/domains`, { domain: 'nope.co.za' })).status,
      ).toBe(403);
      expect(
        (await send(who, 'POST', `/customers/${acme}/contacts`, { email: 'a@nope.co.za' })).status,
      ).toBe(403);
    }
    for (const who of ['sipho', 'lerato', 'admin']) {
      await ok(await send(who, 'PATCH', `/customers/${acme}`, { notes: `Notes by ${who}` }));
    }
    // Someone who works no team can't even look.
    await db.pool.query(
      "INSERT INTO users (organisation_id, email, display_name, status) VALUES ($1, 'nobody@example.com', 'No Team', 'active')",
      [ORG],
    );
    users.set(
      'nobody',
      (await db.pool.query("SELECT id FROM users WHERE email = 'nobody@example.com'")).rows[0].id,
    );
    expect((await send('nobody', 'GET', '/customers')).status).toBe(403);
  });

  it('refuses a duplicate name and handles archiving', async () => {
    const id = await createCompany('Globex');
    expect((await send('lerato', 'POST', '/customers', { name: 'globex' })).status).toBe(409);
    expect((await send('lerato', 'POST', '/customers', { name: '  ' })).status).toBe(400);
    await ok(await send('lerato', 'PATCH', `/customers/${id}`, { archived: true }));
    const active = await ok<CompanySummary[]>(await send('anika', 'GET', '/customers'));
    expect(active.map((c) => c.name)).not.toContain('Globex');
    const all = await ok<CompanySummary[]>(await send('anika', 'GET', '/customers?archived=true'));
    expect(all.find((c) => c.name === 'Globex')?.archived).toBe(true);
    await ok(await send('lerato', 'PATCH', `/customers/${id}`, { archived: false }));
    const back = await ok<CompanySummary[]>(await send('anika', 'GET', '/customers?q=glob'));
    expect(back.map((c) => c.name)).toEqual(['Globex']);
    expect((await send('anika', 'GET', '/customers/not-a-uuid')).status).toBe(400);
  });

  it('keeps a domain with one company and links waiting contacts when it is added', async () => {
    const initech = await createCompany('Initech');
    const hooli = await createCompany('Hooli');
    // A requester who arrived before the domain was known has no company.
    await db.pool.query(
      "INSERT INTO requesters (organisation_id, email) VALUES ($1, 'Peter@Initech.co.za'), ($1, 'x@other.co.za')",
      [ORG],
    );
    const added = await ok<{ linkedContacts: number }>(
      await send('sipho', 'POST', `/customers/${initech}/domains`, { domain: ' @Initech.CO.za ' }),
    );
    expect(added.linkedContacts).toBe(1);
    const detail = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`));
    expect(detail.domains.map((d) => d.domain)).toEqual(['initech.co.za']);
    expect(detail.contacts.map((c) => c.email)).toEqual(['Peter@Initech.co.za']);
    // Another company can't take the same domain; bad domains are refused.
    const clash = await send('sipho', 'POST', `/customers/${hooli}/domains`, {
      domain: 'initech.co.za',
    });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as { message: string }).message).toContain('Initech');
    expect(
      (await send('sipho', 'POST', `/customers/${hooli}/domains`, { domain: 'nodot' })).status,
    ).toBe(400);
    // Removing a domain leaves its contacts where they are.
    await ok(
      await send('sipho', 'DELETE', `/customers/${initech}/domains/${detail.domains[0]!.id}`),
    );
    const after = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`));
    expect(after.domains).toEqual([]);
    expect(after.contacts).toHaveLength(1);
    // A domain id from another company can't be removed through this one.
    const hooliDomain = await ok<{ id: string }>(
      await send('sipho', 'POST', `/customers/${hooli}/domains`, { domain: 'hooli.com' }),
    );
    expect(
      (await send('sipho', 'DELETE', `/customers/${initech}/domains/${hooliDomain.id}`)).status,
    ).toBe(404);
  });

  it('adds, edits and moves contacts and marks them VIP, which shows on tickets', async () => {
    const umbrella = await createCompany('Umbrella');
    const wayne = await createCompany('Wayne');
    const { id } = await ok<{ id: string }>(
      await send('sipho', 'POST', `/customers/${umbrella}/contacts`, {
        email: 'alice@umbrella.co.za',
        displayName: 'Alice',
        vip: true,
      }),
    );
    expect(
      (
        await send('sipho', 'POST', `/customers/${umbrella}/contacts`, {
          email: 'ALICE@umbrella.co.za',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await send('sipho', 'POST', `/customers/${wayne}/contacts`, {
          email: 'alice@umbrella.co.za',
        })
      ).status,
    ).toBe(409);
    expect(
      (await send('sipho', 'POST', `/customers/${wayne}/contacts`, { email: 'bad' })).status,
    ).toBe(400);
    await ok(
      await send('sipho', 'POST', `/customers/${umbrella}/contacts`, {
        email: 'bob@umbrella.co.za',
      }),
    );
    const summary = await ok<CompanySummary[]>(await send('anika', 'GET', '/customers'));
    expect(summary.find((c) => c.name === 'Umbrella')).toMatchObject({
      contactCount: 2,
      vipCount: 1,
    });
    // VIPs list first.
    const detail = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${umbrella}`));
    expect(detail.contacts.map((c) => c.email)).toEqual([
      'alice@umbrella.co.za',
      'bob@umbrella.co.za',
    ]);

    // A ticket from a VIP contact shows the star and the VIP filter finds it.
    await ok(
      await send('anika', 'POST', '/tickets', {
        subject: 'Vault door stuck',
        requesterEmail: 'alice@umbrella.co.za',
        teamNodeId: nodeId,
      }),
    );
    await ok(
      await send('anika', 'POST', '/tickets', {
        subject: 'Mouse wheel squeaks',
        requesterEmail: 'bob@umbrella.co.za',
        teamNodeId: nodeId,
      }),
    );
    const vip = await ok<TicketPage>(await send('anika', 'GET', '/tickets?vip=true'));
    expect(vip.tickets.map((t) => t.subject)).toEqual(['Vault door stuck']);
    expect(vip.tickets[0]!.requester?.vip).toBe(true);
    const all = await ok<TicketPage>(await send('anika', 'GET', '/tickets'));
    expect(all.tickets.find((t) => t.subject === 'Mouse wheel squeaks')?.requester?.vip).toBe(
      false,
    );

    // Un-VIP, edit and move; the email can't be changed and archived companies are refused.
    await ok(
      await send('sipho', 'PATCH', `/customers/contacts/${id}`, {
        vip: false,
        phone: '082 555 0100',
        companyId: wayne,
      }),
    );
    expect((await ok<TicketPage>(await send('anika', 'GET', '/tickets?vip=true'))).tickets).toEqual(
      [],
    );
    const moved = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${wayne}`));
    expect(moved.contacts[0]).toMatchObject({
      email: 'alice@umbrella.co.za',
      phone: '082 555 0100',
    });
    expect(
      (await send('sipho', 'PATCH', `/customers/contacts/${id}`, { email: 'new@x.co.za' })).status,
    ).toBe(400);
    expect((await send('anika', 'PATCH', `/customers/contacts/${id}`, { vip: true })).status).toBe(
      403,
    );
    await ok(await send('sipho', 'PATCH', `/customers/${umbrella}`, { archived: true }));
    // Nothing new can be added to an archived company either.
    expect(
      (
        await send('sipho', 'POST', `/customers/${umbrella}/contacts`, {
          email: 'c@umbrella.co.za',
        })
      ).status,
    ).toBe(400);
    expect(
      (await send('sipho', 'POST', `/customers/${umbrella}/domains`, { domain: 'umbrella.co.za' }))
        .status,
    ).toBe(400);
    expect(
      (await send('sipho', 'PATCH', `/customers/contacts/${id}`, { companyId: umbrella })).status,
    ).toBe(400);
    expect(
      (await send('sipho', 'PATCH', `/customers/contacts/${wayne}`, { vip: true })).status,
    ).toBe(404);
  });

  it('keeps one primary billing contact per customer, from its own contacts only', async () => {
    const initech = await createCompany('Billing Test A');
    const hooli = await createCompany('Billing Test B');
    const mine = await ok<{ id: string }>(
      await send('sipho', 'POST', `/customers/${initech}/contacts`, {
        email: 'bill@billing-a.invalid',
      }),
    );
    const theirs = await ok<{ id: string }>(
      await send('sipho', 'POST', `/customers/${hooli}/contacts`, {
        email: 'gavin@billing-b.invalid',
      }),
    );
    expect(
      (await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`)))
        .billingContactId,
    ).toBe(null);
    // Someone else's contact, a made-up one and people who may not change customers are refused.
    expect(
      (await send('sipho', 'PATCH', `/customers/${initech}`, { billingContactId: theirs.id }))
        .status,
    ).toBe(400);
    expect(
      (await send('anika', 'PATCH', `/customers/${initech}`, { billingContactId: mine.id })).status,
    ).toBe(403);
    await ok(await send('sipho', 'PATCH', `/customers/${initech}`, { billingContactId: mine.id }));
    expect(
      (await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`)))
        .billingContactId,
    ).toBe(mine.id);
    // Moving that contact to another customer clears it.
    await ok(await send('sipho', 'PATCH', `/customers/contacts/${mine.id}`, { companyId: hooli }));
    expect(
      (await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`)))
        .billingContactId,
    ).toBe(null);
  });

  it('looks up an email address for the New ticket form', async () => {
    const lookup = async (email: string) =>
      ok<{
        contact: { displayName: string | null; vip: boolean } | null;
        company: { name: string } | null;
      }>(await send('anika', 'GET', `/customers/lookup?email=${encodeURIComponent(email)}`));
    // A saved contact: name, VIP and company.
    expect(await lookup('ALICE@umbrella.co.za')).toMatchObject({
      contact: { displayName: 'Alice', vip: false },
      company: { name: 'Wayne' },
    });
    // Someone new on a known domain: only the company.
    expect(await lookup('new.person@hooli.com')).toEqual({
      contact: null,
      company: expect.objectContaining({ name: 'Hooli' }),
    });
    // Unknown, or not an address: nothing.
    expect(await lookup('someone@unknown.example')).toEqual({ contact: null, company: null });
    expect(await lookup('not an address')).toEqual({ contact: null, company: null });
    expect((await fetch(`${base}/customers/lookup?email=a@b.co`)).status).toBe(401);
  });

  it('suggests saved contacts while an email address is typed', async () => {
    const suggest = async (q: string, who = 'anika') =>
      ok<{ email: string; vip: boolean; company: string | null }[]>(
        await send(who, 'GET', `/customers/suggestions?q=${encodeURIComponent(q)}`),
      );
    expect((await suggest('alice@umb')).map((c) => c.email)).toEqual(['alice@umbrella.co.za']);
    expect((await suggest('UMBRELLA')).map((c) => c.email)).toEqual([
      'alice@umbrella.co.za',
      'bob@umbrella.co.za',
    ]);
    expect(await suggest('a')).toEqual([]);
    expect(await suggest('%%')).toEqual([]);
    expect((await send('nobody', 'GET', '/customers/suggestions?q=alice')).status).toBe(403);
  });

  it('manages sites: address, at least one contact, many to many, archive, permissions', async () => {
    const initech = await createCompany('Initech Sites');
    const other = await createCompany('Hooli Sites');
    const contact = async (company: string, email: string) =>
      (
        await ok<{ id: string }>(
          await send('lerato', 'POST', `/customers/${company}/contacts`, { email }),
        )
      ).id;
    const bob = await contact(initech, 'bob@initech-sites.co.za');
    const sue = await contact(initech, 'sue@initech-sites.co.za');
    const outsider = await contact(other, 'x@hooli-sites.co.za');

    // Viewers can't change; a site needs an address and a contact from the same company.
    const body = { name: 'Head office', address: '1 Main Road\nCape Town', contactIds: [bob] };
    expect((await send('anika', 'POST', `/customers/${initech}/sites`, body)).status).toBe(403);
    expect(
      (await send('lerato', 'POST', `/customers/${initech}/sites`, { ...body, contactIds: [] }))
        .status,
    ).toBe(400);
    expect(
      (
        await send('lerato', 'POST', `/customers/${initech}/sites`, {
          ...body,
          contactIds: [outsider],
        })
      ).status,
    ).toBe(400);
    expect(
      (await send('lerato', 'POST', `/customers/${initech}/sites`, { ...body, address: ' ' }))
        .status,
    ).toBe(400);
    const head = (
      await ok<{ id: string }>(await send('lerato', 'POST', `/customers/${initech}/sites`, body))
    ).id;
    expect((await send('lerato', 'POST', `/customers/${initech}/sites`, body)).status).toBe(409);
    const branch = (
      await ok<{ id: string }>(
        await send('lerato', 'POST', `/customers/${initech}/sites`, {
          name: 'Branch',
          address: '2 Side Street',
          contactIds: [bob, sue],
        }),
      )
    ).id;

    let detail = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`));
    expect(detail.sites.map((x) => [x.name, x.contacts.length])).toEqual([
      ['Branch', 2],
      ['Head office', 1],
    ]);
    // One contact can be on several sites; contacts may also be on none (sue is on one).
    expect(detail.contacts.find((c) => c.id === bob)?.siteIds.sort()).toEqual(
      [head, branch].sort(),
    );
    const summary = await ok<CompanySummary[]>(
      await send('anika', 'GET', '/customers?q=side street'),
    );
    expect(summary.map((c) => c.name)).toEqual(['Initech Sites']);
    expect(summary[0]!.siteCount).toBe(2);

    // The contact list can change but never empties; others are swapped freely.
    expect(
      (await send('lerato', 'PATCH', `/customers/sites/${head}`, { contactIds: [] })).status,
    ).toBe(400);
    await ok(await send('lerato', 'PATCH', `/customers/sites/${head}`, { contactIds: [sue] }));
    // Moving someone who is a site's only contact is refused until another is added.
    expect(
      (await send('lerato', 'PATCH', `/customers/contacts/${sue}`, { companyId: other })).status,
    ).toBe(409);
    await ok(await send('lerato', 'PATCH', `/customers/sites/${head}`, { contactIds: [sue, bob] }));
    // With another contact on every site, the move goes through and clears their site links.
    await ok(await send('lerato', 'PATCH', `/customers/contacts/${sue}`, { companyId: other }));
    detail = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`));
    expect(detail.sites.every((x) => x.contacts.every((c) => c.id === bob))).toBe(true);
    // Archiving keeps the site and its history.
    await ok(await send('lerato', 'PATCH', `/customers/sites/${branch}`, { archived: true }));
    detail = await ok<CompanyDetail>(await send('anika', 'GET', `/customers/${initech}`));
    expect(detail.sites.find((x) => x.id === branch)?.archived).toBe(true);
    expect((await send('anika', 'PATCH', `/customers/sites/${branch}`, { name: 'x' })).status).toBe(
      403,
    );
    const audit = await db.pool.query("SELECT action FROM audit_events WHERE action LIKE 'site.%'");
    expect(audit.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['site.created', 'site.updated', 'site.archived']),
    );
  });

  it('records every look and change in the audit log', async () => {
    const { rows } = await db.pool.query(
      "SELECT DISTINCT action FROM audit_events WHERE action ~ '^(customers|company|contact)' ORDER BY action",
    );
    expect(rows.map((r) => r.action)).toEqual([
      'company.archived',
      'company.created',
      'company.restored',
      'company.updated',
      'company_domain.added',
      'company_domain.removed',
      'contact.created',
      'contact.updated',
      'customers.viewed',
    ]);
  });

  it('keeps one organisation out of another', async () => {
    await db.pool.query(
      "INSERT INTO organisations (id, name, slug) VALUES (gen_random_uuid(), 'Other', 'other')",
    );
    const other = (await db.pool.query("SELECT id FROM organisations WHERE slug = 'other'")).rows[0]
      .id;
    await db.pool.query("INSERT INTO companies (organisation_id, name) VALUES ($1, 'Secret Co')", [
      other,
    ]);
    await db.pool.query(
      "INSERT INTO requesters (organisation_id, email, vip) VALUES ($1, 's@secret.co', true)",
      [other],
    );
    const list = await ok<CompanySummary[]>(await send('admin', 'GET', '/customers?archived=true'));
    expect(list.map((c) => c.name)).not.toContain('Secret Co');
    const count = await withOrganisation(db.appPool, ORG, (c) =>
      c.query("SELECT count(*) FROM requesters WHERE email = 's@secret.co'"),
    );
    expect(count.rows[0].count).toBe('0');
  });
});
