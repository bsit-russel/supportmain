import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { withOrganisation } from '../db/tenant';
import { domainOf, findOrCreateRequester, normaliseDomain } from './requesters';

describe('email domains', () => {
  it('takes the domain from an email address', () => {
    expect(domainOf('Thabo@Example.CO.ZA')).toBe('example.co.za');
    expect(domainOf('odd@name@example.com')).toBe('example.com');
    expect(domainOf('no-at-sign')).toBeNull();
    expect(domainOf('@example.com')).toBeNull();
    expect(domainOf('thabo@')).toBeNull();
  });

  it('tidies a domain the way people type it', () => {
    for (const input of ['example.co.za', ' @Example.co.za ', 'https://www.example.co.za/']) {
      expect(normaliseDomain(input), input).toBe('example.co.za');
    }
    for (const input of ['', 'example', 'exa mple.com', '-bad.com', 'example.c']) {
      expect(normaliseDomain(input), input).toBeNull();
    }
  });
});

describe.skipIf(!testDatabaseUrl)('requesters and companies', () => {
  let db: TestDatabase;
  let orgA: string;
  let orgB: string;
  let acmeA: string;
  let acmeB: string;

  async function one(sql: string, params: unknown[]): Promise<string> {
    const result = await db.pool.query(sql, params);
    return result.rows[0].id as string;
  }

  const requester = (org: string, email: string, displayName?: string) =>
    withOrganisation(db.appPool, org, (client) =>
      findOrCreateRequester(client, org, { email, displayName }),
    );

  beforeAll(async () => {
    db = await createTestDatabase();
    orgA = await one("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id", []);
    orgB = await one("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id", []);
    const company =
      "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id";
    acmeA = await one(company, [orgA]);
    acmeB = await one(company, [orgB]);
    const domain =
      'INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, $3)';
    await db.pool.query(domain, [orgA, acmeA, 'acme.co.za']);
    // Another organisation can have its own customer with the same domain.
    await db.pool.query(domain, [orgB, acmeB, 'acme.co.za']);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('puts a new requester in the company that owns their email domain', async () => {
    const thabo = await requester(orgA, 'Thabo@Acme.co.za', 'Thabo Nkosi');
    expect(thabo).toMatchObject({ displayName: 'Thabo Nkosi', companyId: acmeA });
    const stranger = await requester(orgA, 'someone@gmail.com');
    expect(stranger).toMatchObject({ displayName: null, companyId: null });
  });

  it('finds the same requester whatever the capitals, filling in a missing name only', async () => {
    const first = await requester(orgA, 'naledi@acme.co.za');
    const again = await requester(orgA, 'NALEDI@acme.co.za', 'Naledi Dlamini');
    expect(again.id).toBe(first.id);
    expect(again.displayName).toBe('Naledi Dlamini');
    const renamed = await requester(orgA, 'naledi@acme.co.za', 'Someone Else');
    expect(renamed.displayName).toBe('Naledi Dlamini');
  });

  it('keeps names and domains unique, and refuses a malformed domain', async () => {
    await expect(
      db.pool.query("INSERT INTO companies (organisation_id, name) VALUES ($1, 'ACME')", [orgA]),
    ).rejects.toThrow(/companies_org_name_unique/);
    const other = await one(
      "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Other') RETURNING id",
      [orgA],
    );
    const domain =
      'INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, $3)';
    await expect(db.pool.query(domain, [orgA, other, 'acme.co.za'])).rejects.toThrow(
      /company_domains_org_domain_unique/,
    );
    for (const bad of ['not a domain', 'example', '.example.com', 'Example.com']) {
      await expect(db.pool.query(domain, [orgA, other, bad]), bad).rejects.toThrow(
        /company_domains_domain_valid/,
      );
    }
  });

  it('links tickets and companies only within one organisation', async () => {
    const thaboB = await requester(orgB, 'thabo@acme.co.za');
    expect(thaboB.companyId).toBe(acmeB);
    await expect(
      db.pool.query(
        "INSERT INTO work_items (organisation_id, kind, subject, requester_id) VALUES ($1, 'ticket', 'X', $2)",
        [orgA, thaboB.id],
      ),
    ).rejects.toThrow(/work_items_requester_fk/);
    await expect(
      db.pool.query(
        'INSERT INTO requesters (organisation_id, email, company_id) VALUES ($1, $2, $3)',
        [orgA, 'x@example.com', acmeB],
      ),
    ).rejects.toThrow(/requesters_company_fk/);
  });

  it("never shows one organisation another's requesters or companies", async () => {
    await requester(orgB, 'only-b@acme.co.za');
    await withOrganisation(db.appPool, orgA, async (client) => {
      for (const table of ['companies', 'company_domains', 'requesters']) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS total, count(*) FILTER (WHERE organisation_id = $1)::int AS own
           FROM ${table}`,
          [orgA],
        );
        expect(rows[0].total, table).toBe(rows[0].own);
      }
      const found = await client.query(
        "SELECT 1 FROM requesters WHERE email = 'only-b@acme.co.za'",
      );
      expect(found.rowCount).toBe(0);
    });
  });
});
