import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';

export interface Requester {
  id: string;
  email: string;
  displayName: string | null;
  companyId: string | null;
}

/** The part of an email address after the @, in lower case; null if there isn't one. */
export function domainOf(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return null;
  return email
    .slice(at + 1)
    .trim()
    .toLowerCase();
}

const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/**
 * Tidies a domain the way people type it ("@Example.co.za ", "https://example.co.za/")
 * into "example.co.za". Returns null if it isn't a domain.
 */
export function normaliseDomain(input: string): string | null {
  const domain = input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  return DOMAIN.test(domain) ? domain : null;
}

/** The company whose domain matches the email address, if any. */
export async function companyForEmail(client: PoolClient, email: string): Promise<string | null> {
  const domain = domainOf(email);
  if (!domain) return null;
  const { rows } = await client.query<{ companyId: string }>(
    'SELECT company_id AS "companyId" FROM company_domains WHERE domain = $1',
    [domain],
  );
  return rows[0]?.companyId ?? null;
}

/**
 * The requester with this email address, created if new. A new requester joins the company
 * that owns their email domain. An existing requester keeps their details, except that a
 * name is filled in if there wasn't one. Runs inside withOrganisation.
 */
export async function findOrCreateRequester(
  client: PoolClient,
  organisationId: string,
  input: { email: string; displayName?: string | null },
): Promise<Requester> {
  const email = input.email.trim();
  // The placeholder left where someone's details were deleted: nothing may be hung on it again.
  if (email.toLowerCase().endsWith('@deleted.invalid')) {
    throw new BadRequestException('That contact’s personal data was deleted.');
  }
  const name = input.displayName?.trim() || null;
  const companyId = await companyForEmail(client, email);
  const { rows } = await client.query<Requester>(
    `INSERT INTO requesters (organisation_id, email, display_name, company_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (organisation_id, email) DO UPDATE
       SET display_name = COALESCE(requesters.display_name, EXCLUDED.display_name)
     RETURNING id, email, display_name AS "displayName", company_id AS "companyId"`,
    [organisationId, email, name, companyId],
  );
  return rows[0]!;
}
