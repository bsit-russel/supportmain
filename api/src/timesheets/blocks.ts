import type { AgreementType, BlockStatus } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import {
  classifyDated,
  entryDate,
  loadTimeConfig,
  organisationToday,
  type TimeConfig,
} from './config';

/** The company a ticket's time is billed to: a project ticket's own, else the requester's. */
export async function companyOfWorkItem(
  client: PoolClient,
  workItemId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ company_id: string | null }>(
    `SELECT COALESCE(tk.company_id, rq.company_id) AS company_id
     FROM work_items w
     LEFT JOIN requesters rq ON rq.id = w.requester_id
     LEFT JOIN tickets tk ON tk.work_item_id = w.id
     WHERE w.id = $1`,
    [workItemId],
  );
  return rows[0]?.company_id ?? null;
}

export interface Agreement {
  type: AgreementType;
  hourlyRateCents: number | null;
  blockValidityMonths: number | null;
  monthlyMinutes: number | null;
  monthlyFrom: string | null;
}

/** No agreement row means ad hoc with no rate. */
export async function agreementOf(client: PoolClient, companyId: string): Promise<Agreement> {
  const { rows } = await client.query<{
    type: AgreementType;
    hourly_rate_cents: number | null;
    block_validity_months: number | null;
    monthly_minutes: number | null;
    monthly_from: string | null;
  }>(
    `SELECT type, hourly_rate_cents, block_validity_months, monthly_minutes,
            to_char(monthly_from, 'YYYY-MM-DD') AS monthly_from FROM company_agreements
     WHERE company_id = $1`,
    [companyId],
  );
  const r = rows[0];
  // The rate in force today, when the customer's rate has been dated.
  const dated = await client.query<{ rate: number | null }>(
    `SELECT hourly_rate_cents AS rate FROM company_rates
     WHERE company_id = $1 AND effective_from <= $2::date ORDER BY effective_from DESC LIMIT 1`,
    [companyId, await organisationToday(client)],
  );
  return r
    ? {
        type: r.type,
        hourlyRateCents: dated.rows[0] ? dated.rows[0].rate : r.hourly_rate_cents,
        blockValidityMonths: r.block_validity_months,
        monthlyMinutes: r.monthly_minutes,
        monthlyFrom: r.monthly_from,
      }
    : {
        type: 'ad_hoc',
        hourlyRateCents: null,
        blockValidityMonths: 1,
        monthlyMinutes: null,
        monthlyFrom: null,
      };
}

export interface LedgerBlock {
  id: string;
  minutes: number;
  purchasedOn: string;
  /** The last day it can be used, or null when it never expires. */
  expiresOn: string | null;
  /** Billed minutes still unused. */
  left: number;
  expired: boolean;
  /** Added by the monthly allowance, not bought. */
  automatic: boolean;
}

export interface CompanyBlocks {
  validityMonths: number | null;
  blocks: LedgerBlock[];
  /** Blocks still valid today: billed minutes bought, and left. */
  purchased: number;
  left: number;
  /** Unused billed minutes lost because their block expired. */
  expired: number;
}

export interface BlockLedger {
  companies: Map<string, CompanyBlocks>;
  /**
   * Per time entry of a block-hours customer: the billed minutes taken off the blocks. Time
   * is drawn off the oldest valid block first, in date order, so an entry that runs past the
   * end of the blocks is split: the rest of it is charged by the hour.
   */
  covered: Map<string, number>;
  /**
   * Entries of months that have closed and are not frozen yet, with what they took
   * (`freezeClosedMonths` stores them, so later edits cannot change a closed month).
   */
  toFreeze: {
    entryId: string;
    companyId: string;
    month: string;
    covered: number;
    billed: number;
  }[];
  /** Frozen entries' weighted billed minutes then (closed months keep what they were charged). */
  billed: Map<string, number>;
}

/** The last day of the month `months - 1` months after the one `date` (YYYY-MM-DD) is in. */
export function blockExpiry(purchasedOn: string, months: number | null): string | null {
  if (months === null) return null;
  const y = Number(purchasedOn.slice(0, 4));
  const m = Number(purchasedOn.slice(5, 7)) - 1 + months; // first month after the last valid
  const last = new Date(Date.UTC(y, m, 0));
  return last.toISOString().slice(0, 10);
}

/**
 * Works out every block-hours customer's blocks from their billable time, oldest first.
 * Blocks expire (a customer's validity in months, counting the month bought), and unused
 * hours roll over until then. Done when asked, like every other classification, so a
 * multiplier or holiday edit moves it.
 */
export async function blockLedger(
  client: PoolClient,
  config?: TimeConfig,
  onlyCompany?: string,
): Promise<BlockLedger> {
  const cfg = config ?? (await loadTimeConfig(client));
  const params: unknown[] = [];
  const only = onlyCompany ? (params.push(onlyCompany), 'AND a.company_id = $1') : '';
  const { rows: blockRows } = await client.query<{
    company_id: string;
    validity: number | null;
    id: string;
    minutes: number;
    purchased_on: string;
    monthly_minutes: number | null;
    monthly_from: string | null;
  }>(
    `SELECT a.company_id, a.block_validity_months AS validity, b.id, b.minutes,
            to_char(b.purchased_on, 'YYYY-MM-DD') AS purchased_on, a.monthly_minutes,
            to_char(a.monthly_from, 'YYYY-MM-DD') AS monthly_from
     FROM company_agreements a LEFT JOIN company_blocks b ON b.company_id = a.company_id
     WHERE a.type = 'block_hours' ${only}
     ORDER BY b.purchased_on, b.created_at`,
    params,
  );
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: cfg.cal.timeZone }).format(new Date());
  const companies = new Map<string, CompanyBlocks>();
  for (const r of blockRows) {
    let c = companies.get(r.company_id);
    if (!c) {
      c = { validityMonths: r.validity, blocks: [], purchased: 0, left: 0, expired: 0 };
      companies.set(r.company_id, c);
    }
    if (r.id) {
      const expiresOn = blockExpiry(r.purchased_on, r.validity);
      c.blocks.push({
        id: r.id,
        minutes: r.minutes,
        purchasedOn: r.purchased_on,
        expiresOn,
        left: r.minutes,
        expired: expiresOn !== null && today > expiresOn,
        automatic: false,
      });
    }
  }
  // The monthly allowance adds a block on the first of each month, from its first month to this
  // one (never in advance), so nothing is stored for it.
  const done = new Set<string>();
  for (const r of blockRows) {
    if (done.has(r.company_id)) continue;
    done.add(r.company_id);
    const c = companies.get(r.company_id)!;
    if (!r.monthly_minutes || !r.monthly_from) continue;
    let y = Number(r.monthly_from.slice(0, 4));
    let m = Number(r.monthly_from.slice(5, 7));
    const lastY = Number(today.slice(0, 4));
    const lastM = Number(today.slice(5, 7));
    for (let n = 0; n < 1200 && (y < lastY || (y === lastY && m <= lastM)); n++) {
      const purchasedOn = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
      const expiresOn = blockExpiry(purchasedOn, r.validity);
      c.blocks.push({
        id: `auto-${purchasedOn.slice(0, 7)}`,
        minutes: r.monthly_minutes,
        purchasedOn,
        expiresOn,
        left: r.monthly_minutes,
        expired: expiresOn !== null && today > expiresOn,
        automatic: true,
      });
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    c.blocks.sort((a, b) => a.purchasedOn.localeCompare(b.purchasedOn));
  }
  const covered = new Map<string, number>();
  const billed = new Map<string, number>();
  const toFreeze: BlockLedger['toFreeze'] = [];
  // A month freezes five days after it ends, so a late block purchase or a correction on the
  // 1st still counts (today is a local date, so five days back is plain date arithmetic).
  const thisMonth = new Date(Date.parse(`${today}T00:00:00Z`) - 5 * 86_400_000)
    .toISOString()
    .slice(0, 7);
  // What closed months were charged: these entries keep it.
  const frozenParams: unknown[] = [];
  const frozenOnly = onlyCompany ? (frozenParams.push(onlyCompany), 'WHERE company_id = $1') : '';
  const { rows: frozenRows } = await client.query<{
    entry_id: string;
    company_id: string;
    covered_minutes: number;
    billed_weighted: number;
  }>(
    `SELECT entry_id, company_id, covered_minutes, billed_weighted FROM block_cover_frozen ${frozenOnly}`,
    frozenParams,
  );
  const frozen = new Map(frozenRows.map((f) => [f.entry_id, f]));
  const entryParams: unknown[] = [];
  const entryOnly = onlyCompany ? (entryParams.push(onlyCompany), 'AND co.id = $1') : '';
  const { rows } = await client.query<{
    id: string;
    company_id: string;
    started_at: Date;
    ended_at: Date;
  }>(
    `SELECT e.id, co.id AS company_id, e.started_at, e.ended_at
     FROM time_entries e
     JOIN work_items w ON w.id = e.work_item_id
     LEFT JOIN requesters rq ON rq.id = w.requester_id
     LEFT JOIN tickets tk ON tk.work_item_id = w.id
     JOIN companies co ON co.id = COALESCE(tk.company_id, rq.company_id)
     WHERE e.billable AND w.status <> 'cancelled' ${entryOnly}
     ORDER BY e.started_at, e.id`,
    entryParams,
  );
  // Frozen entries first, so entries logged or changed later cannot take hours already
  // promised to a closed month; they draw from the blocks valid on their day first.
  const unfrozen: typeof rows = [];
  for (const r of rows) {
    const f = frozen.get(r.id);
    if (!f || f.company_id !== r.company_id) {
      unfrozen.push(r);
      continue;
    }
    covered.set(r.id, f.covered_minutes);
    billed.set(r.id, f.billed_weighted);
    const c = companies.get(r.company_id);
    if (!c) continue;
    const date = entryDate(cfg.cal, r.started_at.getTime());
    let rest = f.covered_minutes;
    const valid = (b: LedgerBlock) =>
      b.purchasedOn <= date && (b.expiresOn === null || date <= b.expiresOn);
    for (const pass of [true, false]) {
      for (const b of c.blocks) {
        if (rest <= 0) break;
        if (pass && !valid(b)) continue;
        const take = Math.min(rest, b.left);
        b.left -= take;
        rest -= take;
      }
    }
  }
  for (const r of unfrozen) {
    const c = companies.get(r.company_id);
    const closed = entryDate(cfg.cal, r.started_at.getTime()).slice(0, 7) < thisMonth;
    // Other customers' current-month time never needs working out here.
    if (!c && !closed) continue;
    const entry = classifyDated(cfg, r.started_at.getTime(), r.ended_at.getTime());
    const date = entry.pieces[0]?.date ?? today;
    let want = entry.billWeighted;
    let taken = 0;
    for (const b of c?.blocks ?? []) {
      if (want <= 0) break;
      if (b.left <= 0 || b.purchasedOn > date || (b.expiresOn !== null && date > b.expiresOn)) {
        continue;
      }
      const take = Math.min(want, b.left);
      b.left -= take;
      want -= take;
      taken += take;
    }
    if (c) covered.set(r.id, taken);
    if (date.slice(0, 7) < thisMonth) {
      toFreeze.push({
        entryId: r.id,
        companyId: r.company_id,
        month: `${date.slice(0, 7)}-01`,
        covered: taken,
        billed: entry.billWeighted,
      });
    }
  }
  // A customer who is no longer on block hours keeps what their closed months were charged.
  for (const f of frozenRows) {
    if (!covered.has(f.entry_id) && !companies.has(f.company_id)) {
      covered.set(f.entry_id, f.covered_minutes);
      billed.set(f.entry_id, f.billed_weighted);
    }
  }
  for (const c of companies.values()) {
    for (const b of c.blocks) {
      if (b.expired) c.expired += b.left;
      else if (b.purchasedOn > today)
        continue; // bought for later: not valid yet
      else {
        c.purchased += b.minutes;
        c.left += b.left;
      }
    }
  }
  return { companies, covered, billed, toFreeze };
}

/** Low when this percent or less of the valid hours is left; used up when none is valid. */
export function blockStatusOf(
  c: CompanyBlocks | undefined,
  warnPercent: number,
): BlockStatus | null {
  if (!c) return null;
  // A block-hours customer with no valid hours is charged by the hour, so say so.
  if (c.purchased <= 0 || c.left <= 0) return 'used_up';
  return c.left * 100 <= c.purchased * warnPercent ? 'low' : null;
}

/** Block-hours customers that need a warning, for the customer list and page. */
export async function blockStatuses(
  client: PoolClient,
  onlyCompany?: string,
): Promise<Map<string, BlockStatus>> {
  const cfg = await loadTimeConfig(client);
  const ledger = await blockLedger(client, cfg, onlyCompany);
  const out = new Map<string, BlockStatus>();
  for (const [id, c] of ledger.companies) {
    const status = blockStatusOf(c, cfg.raw.blockWarnPercent);
    if (status) out.set(id, status);
  }
  return out;
}

/**
 * Whether new time on this ticket starts as billable: ad hoc
 * and block hours always (block-hours time is billed against the blocks first); managed never,
 * though an agent can still tick it.
 */
export async function billableDefault(
  client: PoolClient,
  workItemId: string,
): Promise<{ billable: boolean; agreement: AgreementType | null }> {
  const companyId = await companyOfWorkItem(client, workItemId);
  if (!companyId) return { billable: true, agreement: null };
  const a = await agreementOf(client, companyId);
  return { billable: a.type !== 'managed', agreement: a.type };
}

/**
 * Freezes the block coverage of every entry in a month that has ended,
 * so editing a block, the allowance, the validity or an old entry afterwards cannot
 * change what a closed month was charged. Run daily; entries already frozen are left alone.
 * Returns how many entries were frozen.
 */
export async function freezeClosedMonths(
  client: PoolClient,
  organisationId: string,
): Promise<number> {
  const { toFreeze } = await blockLedger(client);
  let stored = 0;
  for (const f of toFreeze) {
    const res = await client.query(
      `INSERT INTO block_cover_frozen
         (organisation_id, entry_id, company_id, month, covered_minutes, billed_weighted)
       VALUES ($1, $2, $3, $4::date, $5, $6)
       ON CONFLICT (organisation_id, entry_id) DO UPDATE
         SET company_id = EXCLUDED.company_id, month = EXCLUDED.month,
             covered_minutes = EXCLUDED.covered_minutes, billed_weighted = EXCLUDED.billed_weighted,
             frozen_at = now()
         WHERE block_cover_frozen.company_id <> EXCLUDED.company_id`,
      [organisationId, f.entryId, f.companyId, f.month, f.covered, f.billed],
    );
    stored += res.rowCount ?? 0;
  }
  return stored;
}
