import type {
  CompanySummary,
  SlaClockCounts,
  SlaReport,
  SlaBreach,
  SlaReportGroup,
  TreeNodeView,
} from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { DataTable, type DataColumn } from '@/components/data-table';
import { DownloadMenu } from '@/components/download-menu';
import { PeriodPicker } from '@/components/period-picker';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { monthRange } from '@/lib/date-range';
import { formatMinutes } from '@/lib/time';

/** Share of the finished clocks that met their target, for example "92%"; a dash when none finished. */
function share(c: SlaClockCounts): string {
  const judged = c.met + c.breached;
  return judged ? `${Math.round((c.met / judged) * 100)}%` : '–';
}

const minutes = (m: number | null) => (m === null ? '–' : formatMinutes(m));

const BREACH_COLUMNS: DataColumn<SlaBreach>[] = [
  {
    key: 'ticket',
    name: 'Ticket',
    label: 'Ticket',
    weight: 7,
    required: true,
    cell: (b) => (
      <a className="underline-offset-2 hover:underline" href={`/tickets/${b.ticket}`}>
        {b.ticket}
      </a>
    ),
  },
  { key: 'subject', name: 'Subject', label: 'Subject', weight: 22, cell: (b) => b.subject },
  { key: 'company', name: 'Customer', label: 'Customer', weight: 12, cell: (b) => b.company },
  {
    key: 'priority',
    name: 'Priority',
    label: 'Priority',
    weight: 7,
    cell: (b) => <span className="capitalize">{b.priority}</span>,
  },
  { key: 'team', name: 'Team', label: 'Team', weight: 10, cell: (b) => b.team },
  { key: 'assignee', name: 'Assignee', label: 'Assignee', weight: 10, cell: (b) => b.assignee },
  {
    key: 'clock',
    name: 'Clock',
    label: 'Clock',
    weight: 9,
    cell: (b) => (b.clock === 'response' ? 'First response' : 'Resolution'),
  },
  {
    key: 'target',
    name: 'Target',
    label: 'Target',
    weight: 7,
    right: true,
    cell: (b) => formatMinutes(b.targetMinutes),
  },
  {
    key: 'used',
    name: 'Used',
    label: 'Used',
    weight: 7,
    right: true,
    cell: (b) => (b.usedMinutes === null ? '–' : formatMinutes(b.usedMinutes)),
  },
  {
    key: 'over',
    name: 'Over by',
    label: 'Over by',
    weight: 8,
    right: true,
    cell: (b) => (b.overByMinutes === null ? 'Still open' : formatMinutes(b.overByMinutes)),
  },
];

function Counts({ c }: { c: SlaClockCounts }) {
  return (
    <>
      <td className="border-r py-2 pr-2 pl-2 text-right">{share(c)}</td>
      <td className="border-r py-2 pr-2 pl-2 text-right">{c.met}</td>
      <td
        className={`border-r py-2 pr-2 pl-2 text-right ${c.breached > 0 ? 'font-medium text-red-700 dark:text-red-400' : ''}`}
      >
        {c.breached}
      </td>
      <td className="border-r py-2 pr-2 pl-2 text-right">{c.pending}</td>
    </>
  );
}

function GroupTable({
  title,
  label,
  groups,
  total,
}: {
  title: string;
  label: string;
  groups: readonly SlaReportGroup[];
  total?: SlaReportGroup;
}) {
  const head = 'border-r py-2 pr-2 pl-2 text-right font-medium';
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" aria-label={title}>
        <thead>
          <tr className="text-muted-foreground">
            <th rowSpan={2} className="border-r py-2 pr-2 pl-2 text-left align-bottom font-medium">
              {label}
            </th>
            <th rowSpan={2} className={`${head} align-bottom`}>
              Tickets
            </th>
            <th colSpan={4} className="border-r border-b py-1 pr-2 pl-2 text-center font-medium">
              First response
            </th>
            <th colSpan={4} className="border-r border-b py-1 pr-2 pl-2 text-center font-medium">
              Resolution
            </th>
            <th
              rowSpan={2}
              className={`${head} align-bottom`}
              title="Business time, finished clocks only"
            >
              Avg first response
            </th>
            <th
              rowSpan={2}
              className={`${head} align-bottom`}
              title="Business time, finished clocks only"
            >
              Avg resolution
            </th>
          </tr>
          <tr className="border-b text-muted-foreground">
            {['Met %', 'Met', 'Breached', 'Pending', 'Met %', 'Met', 'Breached', 'Pending'].map(
              (h, i) => (
                <th key={i} className={head}>
                  {h}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.id ?? g.name}>
              <td className="border-r py-2 pr-2 pl-2">{g.name}</td>
              <td className="border-r py-2 pr-2 pl-2 text-right">{g.tickets}</td>
              <Counts c={g.response} />
              <Counts c={g.resolution} />
              <td className="border-r py-2 pr-2 pl-2 text-right">
                {minutes(g.avgResponseMinutes)}
              </td>
              <td className="border-r py-2 pr-2 pl-2 text-right">
                {minutes(g.avgResolutionMinutes)}
              </td>
            </tr>
          ))}
          {groups.length === 0 && (
            <tr>
              <td colSpan={12} className="py-2.5 text-center text-muted-foreground">
                No tickets in this period.
              </td>
            </tr>
          )}
        </tbody>
        {total && groups.length > 0 && (
          <tfoot>
            <tr className="border-t font-semibold">
              <td className="border-r py-2 pr-2 pl-2">{total.name}</td>
              <td className="border-r py-2 pr-2 pl-2 text-right">{total.tickets}</td>
              <Counts c={total.response} />
              <Counts c={total.resolution} />
              <td className="border-r py-2 pr-2 pl-2 text-right">
                {minutes(total.avgResponseMinutes)}
              </td>
              <td className="border-r py-2 pr-2 pl-2 text-right">
                {minutes(total.avgResolutionMinutes)}
              </td>
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

/**
 * SLA compliance: for service tickets created in the
 * period, how many first responses and resolutions met their target, by priority, customer
 * and team, and which tickets breached. Times are business time with paused time left out.
 * For people with reporting rights.
 */
export function SlaReportPage() {
  const [range, setRange] = useState(() => monthRange(0));
  const [priority, setPriority] = useState('');
  const [company, setCompany] = useState('');
  const [team, setTeam] = useState('');
  const params = new URLSearchParams({ from: range.from, to: range.to });
  if (priority) params.set('priority', priority);
  if (company) params.set('company', company);
  if (team) params.set('team', team);
  const query = params.toString();
  const report = useQuery({
    queryKey: ['sla-report', query],
    queryFn: () => api<SlaReport>(`/reports/sla?${query}`),
  });
  const customers = useQuery({
    queryKey: ['customers', { q: '', archived: false }],
    queryFn: () => api<CompanySummary[]>('/customers'),
  });
  const tree = useQuery({ queryKey: ['tree'], queryFn: () => api<TreeNodeView[]>('/tree') });
  const r = report.data;

  return (
    <section className="grid gap-2.5" aria-labelledby="sla-report-title">
      <h2 id="sla-report-title" className="text-lg font-medium">
        SLA report
      </h2>
      <p className="text-sm text-muted-foreground">
        Service tickets created in the period. A first response or resolution is met when it was
        inside its target, in the customer’s business hours; time a ticket spent waiting on the
        customer isn’t counted. Pending means the ticket is still being worked and has no verdict
        yet.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <PeriodPicker from={range.from} to={range.to} onChange={setRange} />
        <Select
          aria-label="Priority"
          value={priority}
          onChange={(e) => setPriority(e.target.value)}
        >
          <option value="">All priorities</option>
          {['urgent', 'high', 'medium', 'low'].map((p) => (
            <option key={p} value={p}>
              {p[0]!.toUpperCase() + p.slice(1)}
            </option>
          ))}
        </Select>
        <Select aria-label="Customer" value={company} onChange={(e) => setCompany(e.target.value)}>
          <option value="">All customers</option>
          {customers.data?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Team" value={team} onChange={(e) => setTeam(e.target.value)}>
          <option value="">All teams</option>
          {tree.data?.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </Select>
        <DownloadMenu
          items={[
            { label: 'Summary (CSV)', href: `/api/reports/sla/export?${query}` },
            { label: 'Summary (Excel)', href: `/api/reports/sla/export?${query}&format=xlsx` },
            {
              label: 'Breached tickets (CSV)',
              href: `/api/reports/sla/export?${query}&part=breaches`,
            },
            {
              label: 'Breached tickets (Excel)',
              href: `/api/reports/sla/export?${query}&part=breaches&format=xlsx`,
            },
          ]}
        />
      </div>
      <FormError error={report.error} />
      {r && (
        <>
          <GroupTable title="By priority" label="Priority" groups={r.byPriority} total={r.total} />
          <GroupTable title="By customer" label="Customer" groups={r.byCustomer} />
          <GroupTable title="By team" label="Team" groups={r.byTeam} />
          <div className="grid gap-1.5">
            <h3 className="font-medium">Breached tickets</h3>
            <DataTable
              tableKey="sla-breaches"
              ariaLabel="Breached tickets"
              rows={r.breaches}
              rowKey={(b) => `${b.ticketId}-${b.clock}`}
              empty="No breaches in this period."
              columns={BREACH_COLUMNS}
            />
          </div>
        </>
      )}
    </section>
  );
}
