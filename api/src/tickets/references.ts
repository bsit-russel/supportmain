import type { PoolClient } from 'pg';

/** T for tickets, K for tasks. */
export type ReferencePrefix = 'T' | 'K';

export const PREFIX_FOR_KIND = { ticket: 'T', task: 'K' } as const satisfies Record<
  'ticket' | 'task',
  ReferencePrefix
>;

/**
 * References carry the day they were made and that day's count:
 * the first ticket on 10 December 2026 is 261210-0001. They are stored as one number,
 * the day (YYMMDD) times 10 000 plus the count, so 2612100001. Numbers below this are the
 * earlier plain style (T-1001), which still find their tickets.
 */
const DATED_FROM = 1_000_000_000;
const PER_DAY = 10_000;

export interface Reference {
  prefix: ReferencePrefix;
  number: number;
}

/** "261210-0001" for a ticket, "K-261210-0001" for a task; "T-1001" for the old style. */
export function formatReference(ref: Reference): string {
  const number = Number(ref.number);
  if (number < DATED_FROM) return `${ref.prefix}-${number}`;
  const day = String(Math.floor(number / PER_DAY)).padStart(6, '0');
  const count = String(number % PER_DAY).padStart(4, '0');
  return `${ref.prefix === 'K' ? 'K-' : ''}${day}-${count}`;
}

/** The same as formatReference, in SQL, for a work_item_references row aliased `r`. */
export const REFERENCE_SQL = `CASE WHEN r.number < ${DATED_FROM} THEN r.prefix || '-' || r.number
  ELSE CASE WHEN r.prefix = 'K' THEN 'K-' ELSE '' END
       || lpad((r.number / ${PER_DAY})::text, 6, '0') || '-'
       || lpad((r.number % ${PER_DAY})::text, 4, '0') END`;

/**
 * Reads a reference the way people type or quote it: "261210-0001", "2612100001",
 * "#261210-0001", "[261210-0001]", "Ticket #261210-0001", "Task #261210-0001",
 * "K-261210-0001", or the old "T-1042", "t1042" and "[T-1042]". Returns null for anything else.
 */
export function parseReference(text: string): Reference | null {
  // The app shows references as "Ticket #261210-0001" and "Task #261210-0001".
  const word = /^\s*\[?\s*(ticket|task)\b\s*/i.exec(text);
  const taskWord = word?.[1]?.toLowerCase() === 'task';
  const rest = word ? text.slice(word[0].length) : text;
  const dated = /^[\s[#]*(?:([TtKk])-?)?(\d{6})-?(\d{4})[\s\]]*$/.exec(rest);
  if (dated) {
    const count = Number(dated[3]);
    if (count <= 0) return null;
    const letter = dated[1]?.toUpperCase() ?? (taskWord ? 'K' : 'T');
    if (word && letter !== (taskWord ? 'K' : 'T')) return null;
    return {
      prefix: letter as ReferencePrefix,
      number: Number(dated[2]) * PER_DAY + count,
    };
  }
  if (word) return null;
  const old = /^[\s[#]*([TtKk])-?(\d{1,9})[\s\]]*$/.exec(text);
  if (!old) return null;
  const number = Number(old[2]);
  if (number <= 0 || number >= DATED_FROM) return null;
  return { prefix: old[1]!.toUpperCase() as ReferencePrefix, number };
}

/**
 * Hands out the next reference for a prefix and makes it the work item's current reference
 * (any earlier one stays, pointing at the same item). Runs inside withOrganisation, in the
 * same transaction that creates or converts the item. The counter row is locked until the
 * transaction ends, so two items can never get the same number; a number is only used up
 * if the transaction commits, and references are never deleted, so none is ever reused.
 */
export async function assignReference(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  prefix: ReferencePrefix,
): Promise<Reference> {
  // Today in the organisation's time zone; the count starts again at 1 each day. The counter
  // never goes backwards, even if the clock or time zone does, so no number repeats.
  const { rows } = await client.query<{ number: string }>(
    `INSERT INTO reference_counters (organisation_id, prefix, last_number)
     SELECT $1, $2, to_char(now() AT TIME ZONE o.time_zone, 'YYMMDD')::bigint * ${PER_DAY} + 1
     FROM organisations o WHERE o.id = $1
     ON CONFLICT (organisation_id, prefix)
       DO UPDATE SET last_number = CASE
         WHEN reference_counters.last_number >= EXCLUDED.last_number
           THEN reference_counters.last_number + 1
         ELSE EXCLUDED.last_number END
     RETURNING last_number AS number`,
    [organisationId, prefix],
  );
  const number = Number(rows[0]!.number);
  if (number % PER_DAY === 0) {
    // 9 999 in one day: the next would spill into another day's numbers.
    throw new Error('No references left for today.');
  }
  await client.query(
    'UPDATE work_item_references SET is_current = false WHERE work_item_id = $1 AND is_current',
    [workItemId],
  );
  await client.query(
    `INSERT INTO work_item_references (organisation_id, prefix, number, work_item_id)
     VALUES ($1, $2, $3, $4)`,
    [organisationId, prefix, number, workItemId],
  );
  return { prefix, number };
}

/** Finds the work item a reference points at, current or former. */
export async function findByReference(
  client: PoolClient,
  ref: Reference,
): Promise<{ workItemId: string; current: Reference } | null> {
  const { rows } = await client.query<{
    workItemId: string;
    prefix: ReferencePrefix;
    number: number;
  }>(
    `SELECT r.work_item_id AS "workItemId", c.prefix, c.number
     FROM work_item_references r
     JOIN work_item_references c ON c.work_item_id = r.work_item_id AND c.is_current
     WHERE r.prefix = $1 AND r.number = $2`,
    [ref.prefix, ref.number],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    workItemId: row.workItemId,
    current: { prefix: row.prefix, number: Number(row.number) },
  };
}

/** A work item's current reference, formatted, such as 261210-0001. */
export async function currentReference(client: PoolClient, workItemId: string): Promise<string> {
  const { rows } = await client.query<{ prefix: 'T' | 'K'; number: string }>(
    'SELECT prefix, number FROM work_item_references WHERE work_item_id = $1 AND is_current',
    [workItemId],
  );
  const r = rows[0]!;
  return formatReference({ prefix: r.prefix, number: Number(r.number) });
}
