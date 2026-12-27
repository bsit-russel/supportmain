import type { PoolClient } from 'pg';
import {
  BASELINE_DATE,
  DATED_FIELDS,
  loadRateChanges,
  organisationToday,
  settingsForDate,
  type DatedField,
  type TimeSettingsRow,
} from './config';

/**
 * Dated rates: changing a rate, multiplier, the rounding block or the
 * km price applies from a date, so work done before it keeps the old value. History is only
 * started by a change: until then the one stored value covers all work. The first change adds
 * a baseline row holding the old value. The first price ever (no rate, or a km price of 0)
 * covers all past work too, unless it is dated in the future.
 */

export async function changeTimeSettings(
  client: PoolClient,
  organisationId: string,
  stored: TimeSettingsRow,
  next: Partial<Record<DatedField, number>>,
  effectiveFrom: string | null,
): Promise<{ from: string; fields: DatedField[] }> {
  const today = await organisationToday(client);
  const from = effectiveFrom ?? today;
  const history = await loadRateChanges(client);
  const fields: DatedField[] = [];
  for (const field of Object.keys(DATED_FIELDS) as DatedField[]) {
    const value = next[field];
    // Compared with what applies on the chosen day, not today, so a planned change can be
    // corrected or followed by one back to today's value.
    const before = settingsForDate(
      stored,
      history.filter((c) => c.field === field),
      from,
    )[DATED_FIELDS[field]];
    if (value === undefined || value === before) continue;
    const dated = history.some((c) => c.field === field);
    if (!dated && field === 'price_per_km_cents' && before === 0 && from <= today) continue;
    fields.push(field);
    const insert = (date: string, value: number) =>
      client.query(
        `INSERT INTO time_rate_changes (organisation_id, field, effective_from, value)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organisation_id, field, effective_from) DO UPDATE SET value = $4`,
        [organisationId, field, date, value],
      );
    // With no history, the value in force today is the stored one, which covered everything.
    if (!dated) await insert(BASELINE_DATE, before);
    await insert(from, value);
  }
  return { from, fields };
}

/** Takes back one dated change of a time setting. Returns false when there is none. */
export async function removeTimeChange(
  client: PoolClient,
  field: DatedField,
  date: string,
): Promise<boolean> {
  if (date <= BASELINE_DATE) return false;
  const done = await client.query(
    'DELETE FROM time_rate_changes WHERE field = $1 AND effective_from = $2',
    [field, date],
  );
  if ((done.rowCount ?? 0) === 0) return false;
  const left = (await loadRateChanges(client)).filter((c) => c.field === field);
  // Only the baseline is left: put its value back as the one value for all work.
  if (left.length === 1 && left[0]!.effectiveFrom === BASELINE_DATE) {
    // `field` is one of DATED_FIELDS' own keys, never typed input.
    await client.query(`UPDATE time_settings SET ${field} = $1`, [left[0]!.value]);
    await client.query('DELETE FROM time_rate_changes WHERE field = $1', [field]);
  }
  return true;
}

export interface CompanyRate {
  effectiveFrom: string;
  hourlyRateCents: number | null;
}

/** A customer's dated rates, oldest first. */
export async function companyRates(client: PoolClient, companyId: string): Promise<CompanyRate[]> {
  const { rows } = await client.query<CompanyRate>(
    `SELECT to_char(effective_from, 'YYYY-MM-DD') AS "effectiveFrom",
            hourly_rate_cents AS "hourlyRateCents"
     FROM company_rates WHERE company_id = $1 ORDER BY effective_from`,
    [companyId],
  );
  return rows;
}

export async function changeCompanyRate(
  client: PoolClient,
  organisationId: string,
  companyId: string,
  before: number | null,
  next: number | null,
  effectiveFrom: string | null,
): Promise<void> {
  const today = await organisationToday(client);
  const from = effectiveFrom ?? today;
  const history = await companyRates(client, companyId);
  const dated = history.length > 0;
  // What applies on the chosen day (the baseline row covers everything before the first change).
  const inForce = dated
    ? (history.filter((r) => r.effectiveFrom <= from).at(-1)?.hourlyRateCents ?? null)
    : before;
  if (inForce === next) return;
  if (!dated && before === null && from <= today) return;
  const insert = (date: string, value: number | null) =>
    client.query(
      `INSERT INTO company_rates (organisation_id, company_id, effective_from, hourly_rate_cents)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (organisation_id, company_id, effective_from)
       DO UPDATE SET hourly_rate_cents = $4`,
      [organisationId, companyId, date, value],
    );
  if (!dated) await insert(BASELINE_DATE, before);
  await insert(from, next);
}

export async function removeCompanyRate(
  client: PoolClient,
  companyId: string,
  date: string,
): Promise<boolean> {
  if (date <= BASELINE_DATE) return false;
  const done = await client.query(
    'DELETE FROM company_rates WHERE company_id = $1 AND effective_from = $2',
    [companyId, date],
  );
  if ((done.rowCount ?? 0) === 0) return false;
  const left = await companyRates(client, companyId);
  if (left.length === 1 && left[0]!.effectiveFrom === BASELINE_DATE) {
    await client.query(
      'UPDATE company_agreements SET hourly_rate_cents = $2 WHERE company_id = $1',
      [companyId, left[0]!.hourlyRateCents],
    );
    await client.query('DELETE FROM company_rates WHERE company_id = $1', [companyId]);
  }
  return true;
}

/** The changes to show, newest first, each with what it replaced; baselines are not changes. */
export function listChanges<T extends { effectiveFrom: string }, V>(
  rows: readonly T[],
  value: (row: T) => V,
): { from: string; value: V; previous: V }[] {
  return rows
    .map((row, i) =>
      row.effectiveFrom <= BASELINE_DATE || i === 0
        ? null
        : { from: row.effectiveFrom, value: value(row), previous: value(rows[i - 1]!) },
    )
    .filter((c) => c !== null)
    .reverse();
}
