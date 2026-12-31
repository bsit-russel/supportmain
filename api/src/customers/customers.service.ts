import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import type {
  CompanyDetail,
  CompanySummary,
  ContactLookup,
  ContactSuggestion,
  ContactView,
  SiteView,
  TicketSiteOption,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { blockStatuses } from '../timesheets/blocks';
import { markRequesterTicketsStale } from '../sla/sla';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { domainOf } from '../tickets/requesters';

const NOT_FOUND = 'That company does not exist.';
const ARCHIVED = 'That company is archived. Restore it first.';
const CONTACT_NOT_FOUND = 'That contact does not exist.';

interface CompanyRow {
  id: string;
  name: string;
  notes: string | null;
  billing_contact_id: string | null;
  archived_at: Date | null;
}

import { isGenericDomain } from '../mail/public-domains';

/** Customer companies, their email domains and contacts (requesters), with VIP marking. */
@Injectable()
export class CustomersService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    // Two people saving the same name, domain or email at once: the database's unique rule
    // stops the second, and they get the same friendly answer as the ordinary check.
    return withOrganisation(this.pool, s.organisationId, work).catch((error: unknown) => {
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictException('That already exists. Reload the page and try again.');
      }
      throw error;
    });
  }

  /** Saved contacts whose email or name contains the typed text, for suggestions while typing. */
  suggest(s: ActiveSession, text: string): Promise<ContactSuggestion[]> {
    return this.run(s, async (client) => {
      const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const { rows } = await client.query<ContactSuggestion>(
        `SELECT r.email::text AS email, r.display_name AS "displayName", r.vip,
                c.name::text AS company
         FROM requesters r LEFT JOIN companies c ON c.id = r.company_id
         WHERE r.erased_at IS NULL AND (r.email::text ILIKE $1 OR r.display_name ILIKE $1)
         ORDER BY r.vip DESC, r.email LIMIT 8`,
        [like],
      );
      return rows;
    });
  }

  /** What is known about an email address, for the New ticket form. Exact matches only. */
  lookup(s: ActiveSession, email: string): Promise<ContactLookup> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<{
        display_name: string | null;
        vip: boolean;
        company_id: string | null;
        company_name: string | null;
      }>(
        `SELECT r.display_name, r.vip, c.id AS company_id, c.name::text AS company_name
         FROM (SELECT $1::citext AS email) q
         LEFT JOIN requesters r ON r.email = q.email
         LEFT JOIN company_domains d ON d.domain = lower(split_part(q.email::text, '@', 2))::citext
         LEFT JOIN companies c ON c.id = COALESCE(r.company_id, d.company_id)`,
        [email],
      );
      const row = rows[0];
      const known = await client.query(
        'SELECT 1 FROM requesters WHERE email = $1 AND erased_at IS NULL',
        [email],
      );
      return {
        contact: known.rowCount
          ? { displayName: row?.display_name ?? null, vip: row?.vip === true }
          : null,
        company:
          row?.company_id && row.company_name
            ? { id: row.company_id, name: row.company_name }
            : null,
      };
    });
  }

  /**
   * The active sites of the customer a new ticket would be for (a saved requester's company,
   * or for a new one the company that owns their address's domain), the requester's own first.
   */
  siteOptions(
    s: ActiveSession,
    who: { email?: string; companyId?: string },
  ): Promise<TicketSiteOption[]> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<TicketSiteOption>(
        `WITH q AS (
           SELECT r.id AS requester_id, COALESCE($2::uuid,
                  CASE WHEN r.id IS NULL THEN d.company_id ELSE r.company_id END) AS company_id
           FROM (SELECT $1::citext AS email) e
           LEFT JOIN requesters r ON r.email = e.email
           LEFT JOIN company_domains d ON d.domain = lower(split_part(e.email::text, '@', 2))::citext)
         SELECT st.id, st.name, st.address,
                EXISTS (SELECT 1 FROM site_contacts sc
                        WHERE sc.site_id = st.id AND sc.requester_id = q.requester_id) AS "forRequester"
         FROM q JOIN company_sites st ON st.company_id = q.company_id
         WHERE st.archived_at IS NULL
         ORDER BY 4 DESC, lower(st.name), st.id`,
        [who.email ?? null, who.companyId ?? null],
      );
      return rows;
    });
  }

  /** Companies with their domains and counts; archived ones only when asked for. */
  list(s: ActiveSession, opts: { q?: string; archived?: boolean }): Promise<CompanySummary[]> {
    return this.run(s, async (client) => {
      await recordAudit(client, s.organisationId, { action: 'customers.viewed', ...actorOf(s) });
      const params: unknown[] = [opts.archived === true];
      let search = '';
      if (opts.q) {
        params.push(`%${opts.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        search = `AND (c.name ILIKE $2 OR EXISTS (SELECT 1 FROM company_domains d
                       WHERE d.company_id = c.id AND d.domain ILIKE $2)
                    OR EXISTS (SELECT 1 FROM company_sites st WHERE st.company_id = c.id
                       AND (st.name ILIKE $2 OR st.address ILIKE $2))
                    OR EXISTS (SELECT 1 FROM requesters r WHERE r.company_id = c.id
                       AND r.erased_at IS NULL AND (r.email::text ILIKE $2 OR r.display_name ILIKE $2)))`;
      }
      const { rows } = await client.query<{
        id: string;
        name: string;
        archived_at: Date | null;
        domains: string[];
        contacts: string;
        vips: string;
        sites: string;
      }>(
        `SELECT c.id, c.name::text AS name, c.archived_at,
                COALESCE((SELECT array_agg(d.domain::text ORDER BY d.domain)
                          FROM company_domains d WHERE d.company_id = c.id), '{}') AS domains,
                (SELECT count(*) FROM requesters r WHERE r.company_id = c.id
                 AND r.erased_at IS NULL) AS contacts,
                (SELECT count(*) FROM requesters r WHERE r.company_id = c.id AND r.vip) AS vips,
                (SELECT count(*) FROM company_sites st
                 WHERE st.company_id = c.id AND st.archived_at IS NULL) AS sites
         FROM companies c
         WHERE ($1 OR c.archived_at IS NULL) ${search}
         ORDER BY c.name`,
        params,
      );
      const blocks = await blockStatuses(client);
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        domains: r.domains,
        contactCount: Number(r.contacts),
        vipCount: Number(r.vips),
        siteCount: Number(r.sites),
        archived: r.archived_at !== null,
        blockStatus: blocks.get(r.id) ?? null,
      }));
    });
  }

  private async detail(client: PoolClient, id: string): Promise<CompanyDetail> {
    const company = (
      await client.query<CompanyRow>(
        'SELECT id, name::text AS name, notes, billing_contact_id, archived_at FROM companies WHERE id = $1',
        [id],
      )
    ).rows[0];
    if (!company) throw new NotFoundException(NOT_FOUND);
    const domains = await client.query<{ id: string; domain: string }>(
      'SELECT id, domain::text AS domain FROM company_domains WHERE company_id = $1 ORDER BY domain',
      [id],
    );
    const contacts = await client.query<ContactView>(
      `SELECT r.id, r.email::text AS email, r.display_name AS "displayName", r.phone, r.vip,
              COALESCE((SELECT array_agg(sc.site_id ORDER BY sc.site_id) FROM site_contacts sc
                        WHERE sc.requester_id = r.id), '{}') AS "siteIds"
       FROM requesters r WHERE r.company_id = $1 AND r.erased_at IS NULL
       ORDER BY r.vip DESC, lower(COALESCE(r.display_name, r.email::text))`,
      [id],
    );
    const siteRows = await client.query<{
      id: string;
      name: string;
      address: string;
      notes: string | null;
      archived_at: Date | null;
    }>(
      `SELECT id, name, address, notes, archived_at FROM company_sites
       WHERE company_id = $1 ORDER BY archived_at IS NOT NULL, lower(name)`,
      [id],
    );
    const links = await client.query<{
      site_id: string;
      id: string;
      email: string;
      display_name: string | null;
    }>(
      `SELECT sc.site_id, r.id, r.email::text AS email, r.display_name
       FROM site_contacts sc JOIN requesters r ON r.id = sc.requester_id
       JOIN company_sites st ON st.id = sc.site_id
       WHERE st.company_id = $1 ORDER BY lower(COALESCE(r.display_name, r.email::text))`,
      [id],
    );
    const sites: SiteView[] = siteRows.rows.map((st) => ({
      id: st.id,
      name: st.name,
      address: st.address,
      notes: st.notes,
      archived: st.archived_at !== null,
      contacts: links.rows
        .filter((l) => l.site_id === st.id)
        .map((l) => ({ id: l.id, email: l.email, displayName: l.display_name })),
    }));
    return {
      id: company.id,
      name: company.name,
      notes: company.notes,
      billingContactId: company.billing_contact_id,
      archived: company.archived_at !== null,
      blockStatus: (await blockStatuses(client, id)).get(id) ?? null,
      domains: domains.rows,
      contacts: contacts.rows,
      sites,
    };
  }

  /** One company's page. Contacts are personal data, so opening it is recorded. */
  get(s: ActiveSession, id: string): Promise<CompanyDetail> {
    return this.run(s, async (client) => {
      const detail = await this.detail(client, id);
      await recordAudit(client, s.organisationId, {
        action: 'customers.viewed',
        ...actorOf(s),
        details: { company: detail.name },
      });
      return detail;
    });
  }

  create(
    s: ActiveSession,
    input: { name: string; notes?: string | null },
  ): Promise<{ id: string }> {
    return this.run(s, async (client) => {
      const taken = await client.query('SELECT 1 FROM companies WHERE name = $1', [input.name]);
      if (taken.rowCount) throw new ConflictException('A company with that name already exists.');
      const { rows } = await client.query<{ id: string }>(
        'INSERT INTO companies (organisation_id, name, notes) VALUES ($1, $2, $3) RETURNING id',
        [s.organisationId, input.name, input.notes?.trim() || null],
      );
      await recordAudit(client, s.organisationId, {
        action: 'company.created',
        ...actorOf(s),
        details: { company: input.name },
      });
      return { id: rows[0]!.id };
    });
  }

  update(
    s: ActiveSession,
    id: string,
    input: {
      name?: string;
      notes?: string | null;
      billingContactId?: string | null;
      archived?: boolean;
    },
  ): Promise<void> {
    return this.run(s, async (client) => {
      const current = (
        await client.query<CompanyRow>(
          'SELECT id, name::text AS name, notes, billing_contact_id, archived_at FROM companies WHERE id = $1 FOR UPDATE',
          [id],
        )
      ).rows[0];
      if (!current) throw new NotFoundException(NOT_FOUND);
      if (input.name !== undefined && input.name !== current.name) {
        const taken = await client.query('SELECT 1 FROM companies WHERE name = $1 AND id <> $2', [
          input.name,
          id,
        ]);
        if (taken.rowCount) throw new ConflictException('A company with that name already exists.');
      }
      const name = input.name ?? current.name;
      const notes = input.notes === undefined ? current.notes : input.notes?.trim() || null;
      await client.query('UPDATE companies SET name = $2, notes = $3 WHERE id = $1', [
        id,
        name,
        notes,
      ]);
      const billingContact =
        input.billingContactId === undefined ? current.billing_contact_id : input.billingContactId;
      if (billingContact !== current.billing_contact_id) {
        if (billingContact) {
          const { rowCount } = await client.query(
            'SELECT 1 FROM requesters WHERE id = $1 AND company_id = $2 AND erased_at IS NULL',
            [billingContact, id],
          );
          if (!rowCount) throw new BadRequestException('Pick one of this customer’s contacts.');
        }
        await client.query('UPDATE companies SET billing_contact_id = $2 WHERE id = $1', [
          id,
          billingContact,
        ]);
      }
      if (
        name !== current.name ||
        notes !== current.notes ||
        billingContact !== current.billing_contact_id
      ) {
        await recordAudit(client, s.organisationId, {
          action: 'company.updated',
          ...actorOf(s),
          details: {
            company: name,
            renamedFrom: name !== current.name ? current.name : undefined,
            billingContactChanged: billingContact !== current.billing_contact_id || undefined,
          },
        });
      }
      if (input.archived !== undefined && input.archived !== (current.archived_at !== null)) {
        await client.query(
          `UPDATE companies SET archived_at = ${input.archived ? 'now()' : 'NULL'} WHERE id = $1`,
          [id],
        );
        await recordAudit(client, s.organisationId, {
          action: input.archived ? 'company.archived' : 'company.restored',
          ...actorOf(s),
          details: { company: name },
        });
      }
    });
  }

  /**
   * Gives the company an email domain. A domain belongs to one company, so one already in use
   * is refused. Contacts with that domain who have no company yet join this one.
   */
  addDomain(
    s: ActiveSession,
    companyId: string,
    domain: string,
  ): Promise<{ id: string; linkedContacts: number }> {
    return this.run(s, async (client) => {
      const company = (
        await client.query<{ name: string; archived_at: Date | null }>(
          'SELECT name::text AS name, archived_at FROM companies WHERE id = $1',
          [companyId],
        )
      ).rows[0];
      if (!company) throw new NotFoundException(NOT_FOUND);
      if (company.archived_at) throw new BadRequestException(ARCHIVED);
      if (await isGenericDomain(client, domain)) {
        throw new BadRequestException(
          `${domain} is a webmail domain, so it can’t belong to one customer. Add the person’s own address as a contact instead.`,
        );
      }
      const owner = (
        await client.query<{ name: string }>(
          `SELECT c.name::text AS name FROM company_domains d
           JOIN companies c ON c.id = d.company_id WHERE d.domain = $1`,
          [domain],
        )
      ).rows[0];
      if (owner) {
        throw new ConflictException(`${domain} already belongs to ${owner.name}.`);
      }
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO company_domains (organisation_id, company_id, domain)
         VALUES ($1, $2, $3) RETURNING id`,
        [s.organisationId, companyId, domain],
      );
      const linked = await client.query(
        `UPDATE requesters SET company_id = $1
         WHERE company_id IS NULL AND lower(split_part(email::text, '@', 2)) = $2
         RETURNING id`,
        [companyId, domain],
      );
      await markRequesterTicketsStale(
        client,
        linked.rows.map((r: { id: string }) => r.id),
      );
      await recordAudit(client, s.organisationId, {
        action: 'company_domain.added',
        ...actorOf(s),
        details: { company: company.name, domain, linkedContacts: linked.rowCount ?? 0 },
      });
      return { id: rows[0]!.id, linkedContacts: linked.rowCount ?? 0 };
    });
  }

  /** Removes a domain. Existing contacts stay with the company. */
  removeDomain(s: ActiveSession, companyId: string, domainId: string): Promise<void> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<{ domain: string; company: string }>(
        `DELETE FROM company_domains d USING companies c
         WHERE d.id = $1 AND d.company_id = $2 AND c.id = d.company_id
         RETURNING d.domain::text AS domain, c.name::text AS company`,
        [domainId, companyId],
      );
      if (!rows[0]) throw new NotFoundException('That domain does not exist.');
      await recordAudit(client, s.organisationId, {
        action: 'company_domain.removed',
        ...actorOf(s),
        details: rows[0],
      });
    });
  }

  /** Adds a contact. An existing requester with no company is moved into this one. */
  addContact(
    s: ActiveSession,
    companyId: string,
    input: { email: string; displayName?: string; phone?: string; vip?: boolean },
  ): Promise<{ id: string }> {
    if (input.email.toLowerCase().endsWith('@deleted.invalid')) {
      throw new BadRequestException('That contact’s personal data was deleted.');
    }
    return this.run(s, async (client) => {
      const company = (
        await client.query<{ name: string; archived_at: Date | null }>(
          'SELECT name::text AS name, archived_at FROM companies WHERE id = $1',
          [companyId],
        )
      ).rows[0];
      if (!company) throw new NotFoundException(NOT_FOUND);
      if (company.archived_at) throw new BadRequestException(ARCHIVED);
      if (!domainOf(input.email)) throw new BadRequestException('Enter a valid email address.');
      const existing = (
        await client.query<{ id: string; company_id: string | null; company: string | null }>(
          `SELECT r.id, r.company_id, c.name::text AS company FROM requesters r
           LEFT JOIN companies c ON c.id = r.company_id WHERE r.email = $1`,
          [input.email],
        )
      ).rows[0];
      if (existing?.company_id) {
        throw new ConflictException(
          existing.company_id === companyId
            ? 'That contact is already on this company.'
            : `That email address is already a contact at ${existing.company}.`,
        );
      }
      const name = input.displayName?.trim() || null;
      const phone = input.phone?.trim() || null;
      const vip = input.vip === true;
      let id: string;
      if (existing) {
        id = existing.id;
        await client.query(
          `UPDATE requesters SET company_id = $2, vip = $3,
                  display_name = COALESCE($4, display_name), phone = COALESCE($5, phone)
           WHERE id = $1`,
          [id, companyId, vip, name, phone],
        );
        await markRequesterTicketsStale(client, [id]);
      } else {
        id = (
          await client.query<{ id: string }>(
            `INSERT INTO requesters (organisation_id, email, display_name, phone, company_id, vip)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [s.organisationId, input.email, name, phone, companyId, vip],
          )
        ).rows[0]!.id;
      }
      await recordAudit(client, s.organisationId, {
        action: 'contact.created',
        ...actorOf(s),
        details: { company: company.name, email: input.email, vip },
      });
      return { id };
    });
  }

  /** Changes a contact's name, phone, VIP flag or company. The email address never changes. */
  updateContact(
    s: ActiveSession,
    id: string,
    input: {
      displayName?: string | null;
      phone?: string | null;
      vip?: boolean;
      companyId?: string;
    },
  ): Promise<void> {
    return this.run(s, async (client) => {
      const current = (
        await client.query<{
          email: string;
          display_name: string | null;
          phone: string | null;
          vip: boolean;
          company_id: string | null;
        }>(
          `SELECT email::text AS email, display_name, phone, vip, company_id
           FROM requesters WHERE id = $1 AND erased_at IS NULL FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!current) throw new NotFoundException(CONTACT_NOT_FOUND);
      let companyName: string | undefined;
      if (input.companyId !== undefined) {
        const target = (
          await client.query<{ name: string; archived_at: Date | null }>(
            'SELECT name::text AS name, archived_at FROM companies WHERE id = $1',
            [input.companyId],
          )
        ).rows[0];
        if (!target) throw new NotFoundException(NOT_FOUND);
        if (target.archived_at) {
          throw new BadRequestException(ARCHIVED);
        }
        companyName = target.name;
        if (input.companyId !== current.company_id) {
          // Site links belong to the old company. A site must keep a contact, so the last one
          // can't leave until someone else is put on that site.
          await client.query(
            `SELECT 1 FROM company_sites WHERE id IN (
               SELECT site_id FROM site_contacts WHERE requester_id = $1) FOR UPDATE`,
            [id],
          );
          const stuck = await client.query<{ name: string }>(
            `SELECT st.name FROM site_contacts sc JOIN company_sites st ON st.id = sc.site_id
             WHERE sc.requester_id = $1
               AND (SELECT count(*) FROM site_contacts o WHERE o.site_id = sc.site_id) = 1`,
            [id],
          );
          if (stuck.rowCount) {
            throw new ConflictException(
              `They are the only contact at ${stuck.rows[0]!.name}. Give that site another contact first.`,
            );
          }
          await client.query('DELETE FROM site_contacts WHERE requester_id = $1', [id]);
          // They are no longer this customer's billing contact either.
          await client.query(
            'UPDATE companies SET billing_contact_id = NULL WHERE billing_contact_id = $1',
            [id],
          );
        }
      }
      const next = {
        displayName:
          input.displayName === undefined
            ? current.display_name
            : input.displayName?.trim() || null,
        phone: input.phone === undefined ? current.phone : input.phone?.trim() || null,
        vip: input.vip ?? current.vip,
        companyId: input.companyId ?? current.company_id,
      };
      await client.query(
        'UPDATE requesters SET display_name = $2, phone = $3, vip = $4, company_id = $5 WHERE id = $1',
        [id, next.displayName, next.phone, next.vip, next.companyId],
      );
      if (next.companyId !== current.company_id) {
        await markRequesterTicketsStale(client, [id]);
        // Their tickets follow them to the new customer; a site that isn't the new
        // customer's goes (a project ticket keeps its own customer and site).
        await client.query(
          `UPDATE tickets t SET site_id = NULL
           FROM work_items w, company_sites st
           WHERE w.id = t.work_item_id AND w.requester_id = $1 AND t.company_id IS NULL
             AND st.id = t.site_id AND st.company_id IS DISTINCT FROM $2`,
          [id, next.companyId],
        );
      }
      await recordAudit(client, s.organisationId, {
        action: 'contact.updated',
        ...actorOf(s),
        details: {
          email: current.email,
          ...(next.vip !== current.vip ? { vip: next.vip } : {}),
          ...(next.companyId !== current.company_id ? { movedTo: companyName } : {}),
          ...(next.displayName !== current.display_name || next.phone !== current.phone
            ? { detailsChanged: true }
            : {}),
        },
      });
    });
  }

  /** Checks the contacts are all on this company, and there is at least one. */
  private async checkSiteContacts(
    client: PoolClient,
    companyId: string,
    contactIds: string[],
  ): Promise<string[]> {
    const unique = [...new Set(contactIds)];
    if (unique.length === 0) {
      throw new BadRequestException('A site needs at least one contact.');
    }
    const found = await client.query<{ id: string }>(
      'SELECT id FROM requesters WHERE company_id = $1 AND id = ANY($2::uuid[]) AND erased_at IS NULL',
      [companyId, unique],
    );
    if (found.rowCount !== unique.length) {
      throw new BadRequestException('Contacts for a site must belong to the same company.');
    }
    return unique;
  }

  /** Adds a site with its address and at least one contact. */
  addSite(
    s: ActiveSession,
    companyId: string,
    input: { name: string; address: string; notes?: string | null; contactIds: string[] },
  ): Promise<{ id: string }> {
    return this.run(s, async (client) => {
      const company = (
        await client.query<{ name: string; archived_at: Date | null }>(
          'SELECT name::text AS name, archived_at FROM companies WHERE id = $1 FOR UPDATE',
          [companyId],
        )
      ).rows[0];
      if (!company) throw new NotFoundException(NOT_FOUND);
      if (company.archived_at) throw new BadRequestException(ARCHIVED);
      const contacts = await this.checkSiteContacts(client, companyId, input.contactIds);
      const taken = await client.query(
        'SELECT 1 FROM company_sites WHERE company_id = $1 AND lower(name) = lower($2) AND archived_at IS NULL',
        [companyId, input.name],
      );
      if (taken.rowCount)
        throw new ConflictException('This customer already has a site with that name.');
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO company_sites (organisation_id, company_id, name, address, notes)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [s.organisationId, companyId, input.name, input.address, input.notes?.trim() || null],
      );
      const siteId = rows[0]!.id;
      await client.query(
        `INSERT INTO site_contacts (organisation_id, site_id, requester_id)
         SELECT $1, $2, unnest($3::uuid[])`,
        [s.organisationId, siteId, contacts],
      );
      await recordAudit(client, s.organisationId, {
        action: 'site.created',
        ...actorOf(s),
        details: { company: company.name, site: input.name, contacts: contacts.length },
      });
      return { id: siteId };
    });
  }

  /** Changes a site: its name, address, notes, contacts (the full list) or archived state. */
  updateSite(
    s: ActiveSession,
    siteId: string,
    input: {
      name?: string;
      address?: string;
      notes?: string | null;
      contactIds?: string[];
      archived?: boolean;
    },
  ): Promise<void> {
    return this.run(s, async (client) => {
      const site = (
        await client.query<{
          company_id: string;
          name: string;
          address: string;
          notes: string | null;
          archived_at: Date | null;
          company: string;
          company_archived: Date | null;
        }>(
          `SELECT st.company_id, st.name, st.address, st.notes, st.archived_at,
                  c.name::text AS company, c.archived_at AS company_archived
           FROM company_sites st JOIN companies c ON c.id = st.company_id
           WHERE st.id = $1 FOR UPDATE OF st`,
          [siteId],
        )
      ).rows[0];
      if (!site) throw new NotFoundException('That site does not exist.');
      if (site.company_archived) throw new BadRequestException(ARCHIVED);
      const name = input.name ?? site.name;
      if (name.toLowerCase() !== site.name.toLowerCase()) {
        const taken = await client.query(
          `SELECT 1 FROM company_sites WHERE company_id = $1 AND lower(name) = lower($2)
             AND id <> $3 AND archived_at IS NULL`,
          [site.company_id, name, siteId],
        );
        if (taken.rowCount) {
          throw new ConflictException('This customer already has a site with that name.');
        }
      }
      const address = input.address ?? site.address;
      const notes = input.notes === undefined ? site.notes : input.notes?.trim() || null;
      await client.query(
        'UPDATE company_sites SET name = $2, address = $3, notes = $4 WHERE id = $1',
        [siteId, name, address, notes],
      );
      let contactsChanged = false;
      if (input.contactIds !== undefined) {
        const wanted = await this.checkSiteContacts(client, site.company_id, input.contactIds);
        const before = await client.query<{ requester_id: string }>(
          'SELECT requester_id FROM site_contacts WHERE site_id = $1',
          [siteId],
        );
        const had = new Set(before.rows.map((r) => r.requester_id));
        contactsChanged = wanted.length !== had.size || wanted.some((id) => !had.has(id));
        if (contactsChanged) {
          await client.query('DELETE FROM site_contacts WHERE site_id = $1', [siteId]);
          await client.query(
            `INSERT INTO site_contacts (organisation_id, site_id, requester_id)
             SELECT $1, $2, unnest($3::uuid[])`,
            [s.organisationId, siteId, wanted],
          );
        }
      }
      if (
        name !== site.name ||
        address !== site.address ||
        notes !== site.notes ||
        contactsChanged
      ) {
        await recordAudit(client, s.organisationId, {
          action: 'site.updated',
          ...actorOf(s),
          details: {
            company: site.company,
            site: name,
            renamedFrom: name !== site.name ? site.name : undefined,
            contactsChanged: contactsChanged || undefined,
          },
        });
      }
      if (input.archived !== undefined && input.archived !== (site.archived_at !== null)) {
        if (!input.archived) {
          const clash = await client.query(
            `SELECT 1 FROM company_sites WHERE company_id = $1 AND lower(name) = lower($2)
               AND id <> $3 AND archived_at IS NULL`,
            [site.company_id, name, siteId],
          );
          if (clash.rowCount) {
            throw new ConflictException('This customer already has a site with that name.');
          }
          const left = await client.query('SELECT 1 FROM site_contacts WHERE site_id = $1', [
            siteId,
          ]);
          if (!left.rowCount) {
            throw new ConflictException('Give the site a contact before restoring it.');
          }
        }
        await client.query(
          `UPDATE company_sites SET archived_at = ${input.archived ? 'now()' : 'NULL'} WHERE id = $1`,
          [siteId],
        );
        await recordAudit(client, s.organisationId, {
          action: input.archived ? 'site.archived' : 'site.restored',
          ...actorOf(s),
          details: { company: site.company, site: name },
        });
      }
    });
  }
}
