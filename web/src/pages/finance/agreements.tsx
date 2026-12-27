import type {
  AgreementStatus,
  FinanceAgreementList,
  FinanceAgreementRow,
} from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useMemo, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { DataTable } from '@/components/data-table';
import { DownloadMenu } from '@/components/download-menu';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { formatAmount } from '@/lib/money';
import { AgreementDialog } from '@/pages/finance/agreement-dialog';
import { CYCLE_WORDS, TYPE_WORDS } from '@/pages/finance/words';

const STATUS_WORDS: Record<AgreementStatus, string> = {
  active: 'Active',
  upcoming: 'Upcoming',
  expired: 'Expired',
  cancelled: 'Cancelled',
};
const STATUS_CLASS: Record<AgreementStatus, string> = {
  active: 'text-green-700 dark:text-green-400',
  upcoming: 'text-blue-700 dark:text-blue-400',
  expired: 'text-muted-foreground',
  cancelled: 'text-red-700 dark:text-red-400',
};

interface Column {
  key: string;
  label: (currency: string) => string;
  /** The text shown, and filtered on. */
  text: (r: FinanceAgreementRow) => string;
  /** What the column sorts by, when not its text. */
  sort?: (r: FinanceAgreementRow) => string | number;
  right?: boolean;
  /** How wide the column starts, compared with the others. */
  weight: number;
}

const COLUMNS: Column[] = [
  { key: 'type', weight: 6, label: () => 'Agreement Type', text: (r) => TYPE_WORDS[r.type] },
  { key: 'name', weight: 8, label: () => 'Agreement Name', text: (r) => r.name ?? '' },
  { key: 'company', weight: 9, label: () => 'Company Name', text: (r) => r.companyName },
  { key: 'contact', weight: 8, label: () => 'Contact', text: (r) => r.contactName ?? '' },
  {
    key: 'amount',
    weight: 6,
    label: (c) => `Amount (${c})`,
    text: (r) =>
      r.amountCents === null ? '' : r.amountCents === 0 ? '0,00' : formatAmount(r.amountCents),
    sort: (r) => r.amountCents ?? -1,
    right: true,
  },
  {
    key: 'cycle',
    weight: 6,
    label: () => 'Billing Cycle',
    text: (r) => (r.billingCycle ? CYCLE_WORDS[r.billingCycle] : ''),
  },
  { key: 'start', weight: 6, label: () => 'Date Start', text: (r) => r.dateStart ?? '' },
  { key: 'end', weight: 6, label: () => 'Date End', text: (r) => r.dateEnd ?? '' },
  {
    key: 'status',
    weight: 5,
    label: () => 'Status',
    text: (r) => (r.status ? STATUS_WORDS[r.status] : ''),
  },
  { key: 'location', weight: 8, label: () => 'Location', text: (r) => r.siteName ?? '' },
  { key: 'department', weight: 7, label: () => 'Department', text: (r) => r.departmentName ?? '' },
  {
    key: 'subcontractor',
    weight: 7,
    label: () => 'Subcontractor',
    text: (r) => r.subcontractor ?? '',
  },
  { key: 'territory', weight: 6, label: () => 'Territory', text: (r) => r.territory ?? '' },
  { key: 'prorate', weight: 4, label: () => 'Prorate', text: (r) => (r.prorate ? 'Yes' : 'No') },
  { key: 'companyType', weight: 6, label: () => 'Company Type', text: (r) => r.companyType ?? '' },
  { key: 'next', weight: 7, label: () => 'Next Invoice Date', text: (r) => r.nextInvoiceOn ?? '' },
  {
    key: 'sla',
    weight: 5,
    label: () => 'SLA',
    text: (r) => (r.sla === 'custom' ? 'Custom' : 'Default'),
  },
];

/**
 * The Agreements table: one row per customer with its
 * finance details, for the groups ticked for Finance in Admin, Settings, Visibility. It records
 * details only; rates and blocks of hours stay on the customer page. The type column links
 * there, and the SLA column says whether the customer follows the default SLA.
 */
export function AgreementsPage() {
  const list = useQuery({
    queryKey: ['finance-agreements'],
    queryFn: () => api<FinanceAgreementList>('/finance/agreements'),
  });
  const [filter, setFilter] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [sortKey, setSortKey] = useState('company');
  const [descending, setDescending] = useState(false);
  const [editing, setEditing] = useState<FinanceAgreementRow | null>(null);
  const data = list.data;
  const currency = data?.currency ?? 'ZAR';

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = filter.trim().toLowerCase();
    const column = COLUMNS.find((c) => c.key === sortKey) ?? COLUMNS[2]!;
    const value = (r: FinanceAgreementRow) => column.sort?.(r) ?? column.text(r).toLowerCase();
    return data.rows
      .filter((r) => !type || r.type === type)
      .filter((r) => !status || (status === 'none' ? r.status === null : r.status === status))
      .filter((r) => !needle || COLUMNS.some((c) => c.text(r).toLowerCase().includes(needle)))
      .sort((a, b) => {
        const x = value(a);
        const y = value(b);
        const order =
          typeof x === 'number' && typeof y === 'number'
            ? x - y
            : String(x).localeCompare(String(y));
        return (descending ? -order : order) || a.companyName.localeCompare(b.companyName);
      });
  }, [data, filter, type, status, sortKey, descending]);

  const sortBy = (key: string) => {
    if (key === sortKey) setDescending((d) => !d);
    else {
      setSortKey(key);
      setDescending(false);
    }
  };

  return (
    <section className="grid gap-2.5" aria-labelledby="agreements-title">
      <h2 id="agreements-title" className="text-lg font-medium">
        Agreements
      </h2>
      <p className="text-sm text-muted-foreground">
        Finance details for each customer. The agreement type, hourly rate and blocks of hours are
        set on the customer’s own page. This table only records details; it does no invoicing.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Filter agreements"
          placeholder="Filter the table"
          className="w-56"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Select aria-label="Agreement type" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {Object.entries(TYPE_WORDS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(STATUS_WORDS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
          <option value="none">No dates yet</option>
        </Select>
        <DownloadMenu
          items={[
            { label: 'Agreements (CSV)', href: '/api/finance/agreements/export' },
            { label: 'Agreements (Excel)', href: '/api/finance/agreements/export?format=xlsx' },
          ]}
        />
      </div>
      <FormError error={list.error} />
      <DataTable
        tableKey="agreements"
        ariaLabel="Agreements"
        rows={rows}
        rowKey={(r) => r.companyId}
        sort={{ key: sortKey, descending, onSort: sortBy }}
        empty={
          list.isSuccess
            ? data?.rows.length === 0
              ? 'No customers yet.'
              : 'No agreements match those filters.'
            : null
        }
        columns={COLUMNS.map((c) => ({
          key: c.key,
          name: c.label(currency),
          label: c.label(currency),
          weight: c.weight,
          right: c.right,
          required: c.key === 'company',
          cell: (r: FinanceAgreementRow) =>
            c.key === 'type' || c.key === 'company' || c.key === 'sla' ? (
              <a
                className="underline-offset-2 hover:underline"
                href={`/customers/${r.companyId}`}
                title={
                  c.key === 'sla' ? 'Open the customer to see its SLA' : 'Open the customer page'
                }
              >
                {c.text(r)}
              </a>
            ) : c.key === 'status' && r.status ? (
              <span className={STATUS_CLASS[r.status]}>{c.text(r)}</span>
            ) : (
              c.text(r)
            ),
        }))}
        trailing={
          data?.canEdit
            ? {
                label: 'Edit',
                cell: (r) => (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Edit finance details for ${r.companyName}`}
                    onClick={() => setEditing(r)}
                  >
                    <Pencil />
                  </Button>
                ),
              }
            : undefined
        }
      />
      {editing && data && (
        <AgreementDialog
          row={editing}
          territories={data.territories}
          companyTypes={data.companyTypes}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
