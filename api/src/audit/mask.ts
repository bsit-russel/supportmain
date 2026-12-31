import type { PoolClient } from 'pg';

/**
 * Hiding deleted people's details where append-only records still hold them.
 * The audit log and ticket history can't be edited, so a deleted
 * person's name or email address recorded earlier is replaced when shown: names with "Former
 * staff member", and email addresses kept only to their first letter and domain
 * (j•••@example.com). The full erasure for POPIA requests comes with data deletion.
 */
export const FORMER_STAFF = 'Former staff member';

const EMAIL = /([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

export function maskEmails(text: string): string {
  return text.replace(EMAIL, '$1•••@$2');
}

/** Masks every email address inside a JSON value, leaving everything else as it is. */
export function maskValue<T>(value: T): T {
  if (typeof value === 'string') return maskEmails(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => maskValue(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskValue(v)]),
    ) as T;
  }
  return value;
}

/** Detail keys that hold an amount charged: hourly rates and the price per kilometre. */
const RATE_KEY = /hourlyRate|pricePerKm|rateCents/i;

/** Takes charge-out rates out of an entry's details, for someone who may not see rates. */
export function hideRates<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => hideRates(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !RATE_KEY.test(key))
        .map(([key, v]) => [key, hideRates(v)]),
    ) as T;
  }
  return value;
}

/** Which of these people have been deleted. */
export async function deletedUsers(
  client: PoolClient,
  ids: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!wanted.length) return new Set();
  const { rows } = await client.query<{ id: string }>(
    "SELECT id FROM users WHERE id = ANY($1::uuid[]) AND status = 'deleted'",
    [wanted],
  );
  return new Set(rows.map((r) => r.id));
}
