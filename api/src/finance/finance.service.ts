import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  FinanceAgreementInput,
  FinanceAgreementList,
  FinanceAgreementRow,
  FinanceOptions,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { csvField, type EntryTable } from '../reports/time-report.service';
import { loadTimeSettings } from '../timesheets/config';
import { nextInvoiceOn, statusOf } from './agreement-table';

type Row = Omit<FinanceAgreementRow, 'status' | 'nextInvoiceOn'> & {
  today: string;
  amountCents: string | number | null;
};

const CYCLE_WORDS = {
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  yearly: 'Yearly',
  once_off: 'Once-off',
} as const;
const TYPE_WORDS = { managed: 'Managed', block_hours: 'Block hours', ad_hoc: 'Ad hoc' } as const;
const STATUS_WORDS = {
  active: 'Active',
  upcoming: 'Upcoming',
  expired: 'Expired',
  cancelled: 'Cancelled',
} as const;

/** The Agreements table in Billing: finance details, one agreement per customer. */
@Injectable()
export class FinanceService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private async rows(client: PoolClient): Promise<FinanceAgreementRow[]> {
    const { rows } = await client.query<Row>(
      `SELECT co.id AS "companyId", co.name::text AS "companyName",
              COALESCE(ag.type, 'ad_hoc') AS type, ag.name,
              COALESCE(rq.display_name, rq.email::text) AS "contactName",
              ag.amount_cents AS "amountCents", ag.billing_cycle AS "billingCycle",
              to_char(ag.date_start, 'YYYY-MM-DD') AS "dateStart",
              to_char(ag.date_end, 'YYYY-MM-DD') AS "dateEnd",
              COALESCE(ag.cancelled, false) AS cancelled,
              ag.site_id AS "siteId", st.name AS "siteName",
              ag.department_node_id AS "departmentId", tn.name AS "departmentName",
              ag.subcontractor, ag.territory, COALESCE(ag.prorate, false) AS prorate,
              ag.company_type AS "companyType",
              to_char(ag.next_invoice_on, 'YYYY-MM-DD') AS "nextInvoiceOverride",
              (EXISTS (SELECT 1 FROM sla_targets t WHERE t.company_id = co.id)
               OR EXISTS (SELECT 1 FROM sla_calendars c WHERE c.company_id = co.id)) AS custom_sla,
              to_char((now() AT TIME ZONE o.time_zone)::date, 'YYYY-MM-DD') AS today
       FROM companies co
       CROSS JOIN (SELECT time_zone FROM organisations LIMIT 1) o
       LEFT JOIN company_agreements ag ON ag.company_id = co.id
       LEFT JOIN requesters rq ON rq.id = co.billing_contact_id
       LEFT JOIN company_sites st ON st.id = ag.site_id
       LEFT JOIN tree_nodes tn ON tn.id = ag.department_node_id
       WHERE co.archived_at IS NULL
       ORDER BY co.name::text, co.id`,
    );
    return rows.map((r) => {
      const { today, custom_sla: custom, ...rest } = r as Row & { custom_sla: boolean };
      return {
        ...rest,
        // bigint comes back as text.
        amountCents: r.amountCents === null ? null : Number(r.amountCents),
        status: statusOf(r, today),
        nextInvoiceOn: nextInvoiceOn({ ...r, override: r.nextInvoiceOverride }, today),
        sla: custom ? 'custom' : 'default',
      } satisfies FinanceAgreementRow;
    });
  }

  list(s: ActiveSession, canEdit: boolean): Promise<FinanceAgreementList> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await recordAudit(client, s.organisationId, {
        action: 'finance.viewed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
      });
      const rows = await this.rows(client);
      const distinct = (pick: (r: FinanceAgreementRow) => string | null) =>
        [...new Set(rows.map(pick).filter((v): v is string => !!v))].sort((a, b) =>
          a.localeCompare(b),
        );
      return {
        currency: (await loadTimeSettings(client)).currency,
        canEdit,
        rows,
        territories: distinct((r) => r.territory),
        companyTypes: distinct((r) => r.companyType),
      };
    });
  }

  private async company(client: PoolClient, id: string): Promise<void> {
    const { rows } = await client.query<{ archived: boolean }>(
      'SELECT archived_at IS NOT NULL AS archived FROM companies WHERE id = $1',
      [id],
    );
    if (!rows[0]) throw new NotFoundException('No such customer.');
    if (rows[0].archived) throw new BadRequestException('This customer has been archived.');
  }

  /** What an editor can pick for one customer: its sites and our departments. */
  options(s: ActiveSession, companyId: string): Promise<FinanceOptions> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      const sites = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM company_sites
         WHERE company_id = $1 AND archived_at IS NULL ORDER BY lower(name), id`,
        [companyId],
      );
      const departments = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM tree_nodes WHERE kind = 'department' ORDER BY lower(name), id`,
      );
      return { sites: sites.rows, departments: departments.rows };
    });
  }

  save(
    s: ActiveSession,
    companyId: string,
    input: FinanceAgreementInput,
  ): Promise<FinanceAgreementRow> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      const before = (await this.rows(client)).find((r) => r.companyId === companyId);
      // Keeping what is already there is always fine, even if the site was archived; only a new
      // pick is checked.
      if (input.siteId && input.siteId !== before?.siteId) {
        const { rows } = await client.query(
          'SELECT 1 FROM company_sites WHERE id = $1 AND company_id = $2 AND archived_at IS NULL',
          [input.siteId, companyId],
        );
        if (!rows[0]) throw new BadRequestException('Pick one of this customer’s sites.');
      }
      if (input.departmentId) {
        const { rows } = await client.query(
          "SELECT 1 FROM tree_nodes WHERE id = $1 AND kind = 'department'",
          [input.departmentId],
        );
        if (!rows[0]) throw new BadRequestException('Pick one of our departments.');
      }
      // A new row starts as ad hoc with no rate, exactly what "no agreement" already means for
      // billing; the type, rate and blocks stay on the customer page.
      await client.query(
        `INSERT INTO company_agreements (organisation_id, company_id, type, name, amount_cents,
             billing_cycle, date_start, date_end, cancelled, site_id,
             department_node_id, subcontractor, territory, prorate, company_type, next_invoice_on)
         VALUES ($1, $2, 'ad_hoc', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (organisation_id, company_id) DO UPDATE SET
             name = $3, amount_cents = $4, billing_cycle = $5, date_start = $6, date_end = $7,
             cancelled = $8, site_id = $9, department_node_id = $10,
             subcontractor = $11, territory = $12, prorate = $13, company_type = $14,
             next_invoice_on = $15, updated_at = now()`,
        [
          s.organisationId,
          companyId,
          input.name,
          input.amountCents,
          input.billingCycle,
          input.dateStart,
          input.dateEnd,
          input.cancelled,
          input.siteId,
          input.departmentId,
          input.subcontractor,
          input.territory,
          input.prorate,
          input.companyType,
          input.nextInvoiceOverride,
        ],
      );
      const after = (await this.rows(client)).find((r) => r.companyId === companyId)!;
      const fields = [
        'name',
        'amountCents',
        'billingCycle',
        'dateStart',
        'dateEnd',
        'cancelled',
        'siteId',
        'departmentId',
        'subcontractor',
        'territory',
        'prorate',
        'companyType',
        'nextInvoiceOverride',
      ] as const;
      const changed = fields.filter((f) => before?.[f] !== after[f]);
      // Only the names of the fields: the audit log is open to people without Finance, so it
      // must never hold the amounts or dates themselves.
      if (changed.length > 0) {
        await recordAudit(client, s.organisationId, {
          action: 'finance.agreement_changed',
          ...actorOf(s),
          targetType: 'organisation',
          targetId: s.organisationId,
          details: { companyId, changed },
        });
      }
      return after;
    });
  }

  /** Every customer's row, for CSV and Excel (the screen's filters are not applied). */
  async exportTable(
    s: ActiveSession,
    text: boolean,
  ): Promise<{ table: EntryTable; currency: string }> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await recordAudit(client, s.organisationId, {
        action: 'finance.exported',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
      });
      const currency = (await loadTimeSettings(client)).currency;
      const rows = await this.rows(client);
      return { table: agreementTable(rows, currency, text), currency };
    });
  }
}

export function agreementTable(
  rows: readonly FinanceAgreementRow[],
  currency: string,
  text = true,
): EntryTable {
  const header = [
    'Agreement Type',
    'Agreement Name',
    'Company Name',
    'Contact',
    `Amount (${currency})`,
    'Billing Cycle',
    'Date Start',
    'Date End',
    'Status',
    'Location',
    'Department',
    'Subcontractor',
    'Territory',
    'Prorate',
    'Company Type',
    'Next Invoice Date',
    'SLA',
  ];
  const lines = rows.map((r) => [
    TYPE_WORDS[r.type],
    r.name ?? '',
    r.companyName,
    r.contactName ?? '',
    r.amountCents === null ? '' : text ? (r.amountCents / 100).toFixed(2) : r.amountCents / 100,
    r.billingCycle ? CYCLE_WORDS[r.billingCycle] : '',
    r.dateStart ?? '',
    r.dateEnd ?? '',
    r.status ? STATUS_WORDS[r.status] : '',
    r.siteName ?? '',
    r.departmentName ?? '',
    r.subcontractor ?? '',
    r.territory ?? '',
    r.prorate ? 'Yes' : 'No',
    r.companyType ?? '',
    r.nextInvoiceOn ?? '',
    r.sla === 'custom' ? 'Custom' : 'Default',
  ]);
  return { header, lines };
}

export function agreementCsv(table: EntryTable): string {
  return (
    '\ufeff' +
    [table.header.join(','), ...table.lines.map((l) => l.map(csvField).join(','))].join('\r\n') +
    '\r\n'
  );
}
