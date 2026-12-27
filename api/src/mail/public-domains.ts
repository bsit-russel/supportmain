import type { PoolClient } from 'pg';

/**
 * Email domains that anyone can sign up to. They must never be given to one customer
 * company, or every person with such an address would be matched to it.
 */
export const PUBLIC_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'outlook.co.za',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'live.co.za',
  'msn.com',
  'yahoo.com',
  'yahoo.co.uk',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'mail.com',
  'zoho.com',
  'webmail.co.za',
  'mweb.co.za',
  'telkomsa.net',
  'vodamail.co.za',
  'absamail.co.za',
  'iafrica.com',
  'cybersmart.co.za',
  'afrihost.co.za',
]);

export const isPublicEmailDomain = (domain: string): boolean =>
  PUBLIC_EMAIL_DOMAINS.has(domain.trim().toLowerCase());

/** The webmail domains in force for the organisation: the built-in list with the admin's changes. */
export async function loadGenericDomains(client: PoolClient): Promise<string[]> {
  const { rows } = await client.query<{ domain: string; listed: boolean }>(
    'SELECT domain, listed FROM generic_domain_overrides',
  );
  const set = new Set(PUBLIC_EMAIL_DOMAINS);
  for (const r of rows) {
    if (r.listed) set.add(r.domain);
    else set.delete(r.domain);
  }
  return [...set].sort();
}

/** Whether a domain is on the organisation's list, so it can never be given to one customer. */
export async function isGenericDomain(client: PoolClient, domain: string): Promise<boolean> {
  return (await loadGenericDomains(client)).includes(domain.trim().toLowerCase());
}
