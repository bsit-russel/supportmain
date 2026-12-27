import type { TimeReport, TimeReportRow } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { DataTable, type DataColumn } from '@/components/data-table';
import { DownloadMenu } from '@/components/download-menu';
import { FormError } from '@/components/auth-layout';
import { PeriodPicker } from '@/components/period-picker';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { decimalHours, monthRange } from '@/lib/date-range';
import { formatAmount, useCurrency } from '@/lib/money';

/** The billable share of the rounded hours worked, for example "30%". */
function percentBillable(t: { roundedMinutes: number; billableRoundedMinutes: number }): string {
  return t.roundedMinutes > 0
    ? `${Math.round((t.billableRoundedMinutes / t.roundedMinutes) * 100)}%`
    : '–';
}

/**
 * Time per customer or per agent for a period, with worked hours, rounded hours, the hours to
 * pay and the hours billed (worked hours times the multiplier of each group). For people with
 * reporting rights.
 */
export function TimeReportPage() {
  const [range, setRange] = useState(() => monthRange(0));
  const [groupBy, setGroupBy] = useState<'customer' | 'agent'>('customer');
  const query = `from=${range.from}&to=${range.to}&groupBy=${groupBy}`;
  const report = useQuery({
    queryKey: ['time-report', query],
    queryFn: () => api<TimeReport>(`/reports/time?${query}`),
  });
  const currency = useCurrency();
  const rows = report.data?.rows ?? [];
  const total = report.data?.total;
  const money = (label: string) => (
    <>
      {label}
      <span className="block text-xs font-normal">({currency})</span>
    </>
  );
  const hours = (pick: (r: Omit<TimeReportRow, 'id' | 'name'>) => number) => ({
    cell: (r: TimeReportRow) => decimalHours(pick(r)),
    footer: total ? decimalHours(pick(total)) : null,
  });
  const columns: DataColumn<TimeReportRow>[] = [
    {
      key: 'name',
      name: groupBy === 'customer' ? 'Customer' : 'Agent',
      label: groupBy === 'customer' ? 'Customer' : 'Agent',
      weight: 14,
      required: true,
      cell: (r) => r.name,
      footer: 'Total',
    },
    {
      key: 'logged',
      name: 'Logged',
      label: 'Logged',
      weight: 6,
      right: true,
      ...hours((r) => r.minutes),
    },
    {
      key: 'rounded',
      name: 'Rounded',
      label: 'Rounded',
      weight: 6,
      right: true,
      ...hours((r) => r.roundedMinutes),
    },
    {
      key: 'business',
      name: 'Business',
      label: 'Business',
      weight: 6,
      right: true,
      ...hours((r) => r.business),
    },
    {
      key: 'afterHours',
      name: 'After hours',
      label: 'After hours',
      weight: 6,
      right: true,
      ...hours((r) => r.afterHours),
    },
    {
      key: 'sunday',
      name: 'Sunday / holiday',
      label: 'Sunday / holiday',
      weight: 7,
      right: true,
      ...hours((r) => r.sundayHoliday),
    },
    {
      key: 'billable',
      name: 'Billable hours',
      label: 'Billable hours',
      weight: 7,
      right: true,
      ...hours((r) => r.payMinutes),
    },
    {
      key: 'billed',
      name: 'Billed hours*',
      label: 'Billed hours*',
      title:
        'Hours to invoice: worked hours times the multiplier, less hours covered by prepaid blocks',
      weight: 7,
      right: true,
      ...hours((r) => r.billedMinutes),
    },
    {
      key: 'percent',
      name: '% billable',
      label: '% billable',
      title: 'Billable share of the rounded hours worked',
      weight: 6,
      right: true,
      cell: percentBillable,
      footer: total ? percentBillable(total) : null,
    },
    {
      key: 'prepaid',
      name: 'Prepaid (block)',
      label: 'Prepaid (block)',
      title:
        'Prepaid block hours used. Already paid for, so not part of billed hours or the amount',
      weight: 7,
      right: true,
      cell: (r) => (r.blockMinutes ? decimalHours(r.blockMinutes) : '–'),
      footer: total?.blockMinutes ? decimalHours(total.blockMinutes) : '–',
    },
    {
      key: 'amount',
      name: `Amount (${currency})`,
      label: money('Amount'),
      weight: 7,
      right: true,
      cell: (r) => formatAmount(r.amountCents),
      footer: total ? formatAmount(total.amountCents) : null,
    },
    {
      key: 'km',
      name: 'Travel km',
      label: 'Travel km',
      weight: 6,
      right: true,
      cell: (r) => r.travelKm || '–',
      footer: total ? total.travelKm || '–' : null,
    },
    {
      key: 'travel',
      name: `Travel (${currency})`,
      label: money('Travel'),
      weight: 7,
      right: true,
      cell: (r) => formatAmount(r.travelCents),
      footer: total ? formatAmount(total.travelCents) : null,
    },
  ];

  return (
    <section className="grid gap-2.5" aria-labelledby="time-report-title">
      <h2 id="time-report-title" className="text-lg font-medium">
        Time report
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <PeriodPicker from={range.from} to={range.to} onChange={setRange} />
        <Select
          aria-label="Group by"
          value={groupBy}
          onChange={(e) => setGroupBy(e.target.value as 'customer' | 'agent')}
        >
          <option value="customer">By customer</option>
          <option value="agent">By agent</option>
        </Select>
        <DownloadMenu
          items={[
            {
              label: 'Entries (CSV)',
              href: `/api/reports/time/export?from=${range.from}&to=${range.to}`,
            },
            {
              label: 'Entries (Excel)',
              href: `/api/reports/time/export?from=${range.from}&to=${range.to}&format=xlsx`,
            },
            {
              label: 'For customers (CSV)',
              href: `/api/reports/time/export?from=${range.from}&to=${range.to}&audience=customer`,
            },
            {
              label: 'For customers (Excel)',
              href: `/api/reports/time/export?from=${range.from}&to=${range.to}&audience=customer&format=xlsx`,
            },
          ]}
        />
      </div>
      <FormError error={report.error} />
      <DataTable
        tableKey="time-report"
        ariaLabel="Time report"
        rows={rows}
        rowKey={(r) => r.id ?? 'none'}
        footer={Boolean(total)}
        empty={report.isSuccess ? 'No time logged in this period.' : null}
        columns={columns}
      />
      <p className="text-sm text-muted-foreground">
        * Billed hours are billable hours with block hours deducted.
      </p>
    </section>
  );
}
