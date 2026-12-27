import type { TimesheetEntry, TimesheetView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { DataTable, type DataColumn } from '@/components/data-table';
import { DownloadMenu } from '@/components/download-menu';
import { FormError } from '@/components/auth-layout';
import { PeriodPicker } from '@/components/period-picker';
import { PersonPicker, type PickerPerson } from '@/components/person-picker';
import { Button } from '@/components/ui/button';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { decimalHours, monthRange } from '@/lib/date-range';

/** Short group names: business hours, after hours, Sunday or public holiday. */
const GROUP_CODES = { business: 'BH', afterHours: 'AH', sundayHoliday: 'Sun/Pub' } as const;

const ENTRY_COLUMNS: DataColumn<TimesheetEntry>[] = [
  { key: 'date', name: 'Date', label: 'Date', weight: 9, required: true, cell: (e) => e.date },
  { key: 'time', name: 'Time', label: 'Time', weight: 10, cell: (e) => `${e.start}–${e.end}` },
  {
    key: 'ticket',
    name: 'Ticket',
    label: 'Ticket',
    weight: 38,
    cell: (e) => `${e.ticket} ${e.subject}`,
  },
  { key: 'company', name: 'Customer', label: 'Customer', weight: 18, cell: (e) => e.company },
  { key: 'group', name: 'Group', label: 'Group', weight: 7, cell: (e) => GROUP_CODES[e.group] },
  {
    key: 'rounded',
    name: 'Rounded',
    label: 'Rounded',
    weight: 8,
    right: true,
    cell: (e) => decimalHours(e.roundedMinutes),
  },
  {
    key: 'billable',
    name: 'Billable',
    label: 'Billable',
    weight: 8,
    right: true,
    cell: (e) => (e.billable ? 'Yes' : 'No'),
  },
];

const dayName = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const label = (date: string) => dayName.format(new Date(`${date}T00:00:00Z`));

/**
 * A person's logged time for a period, split into business hours, after hours and Sundays
 * and holidays, with the pay and billed hours worked out.
 * Everyone sees their own; people with reporting rights can pick a colleague.
 */
export function TimesheetPage({
  userId,
  userName,
  overtime = false,
}: {
  userId: string;
  userName: string;
  /** The overtime report: only the time outside business hours, for overtime claims. */
  overtime?: boolean;
}) {
  const access = useAccess();
  const [range, setRange] = useState(() => monthRange(0));
  const [viewing, setViewing] = useState<PickerPerson>({ id: userId, displayName: userName });
  const mayPick = canAnywhere(access.data, 'reports.view');
  const people = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<PickerPerson[]>('/colleagues'),
    enabled: mayPick,
  });
  const query = `from=${range.from}&to=${range.to}&user=${viewing.id}${overtime ? '&overtime=true' : ''}`;
  const sheet = useQuery({
    queryKey: ['timesheet', query],
    queryFn: () => api<TimesheetView>(`/timesheets?${query}`),
  });
  const data = sheet.data;
  const t = data?.total;

  return (
    <section className="grid gap-2.5" aria-labelledby="timesheet-title">
      <h2 id="timesheet-title" className="text-lg font-medium">
        {overtime ? 'Overtime' : 'Timesheet'}
        {viewing.id !== userId ? ` for ${viewing.displayName}` : ''}
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <PeriodPicker from={range.from} to={range.to} onChange={setRange} />
        {mayPick && people.isSuccess && (
          <PersonPicker
            label={overtime ? 'Show overtime for' : 'Show timesheet for'}
            people={[
              { id: userId, displayName: userName },
              ...people.data.filter((p) => p.id !== userId),
            ]}
            value={viewing}
            onPick={setViewing}
            placeholder="Show timesheet for…"
          />
        )}
        {viewing.id !== userId && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => setViewing({ id: userId, displayName: userName })}
          >
            Me
          </Button>
        )}
        <DownloadMenu
          items={[
            { label: 'CSV', href: `/api/timesheets/export?${query}&format=csv` },
            { label: 'Excel', href: `/api/timesheets/export?${query}&format=xlsx` },
          ]}
        />
      </div>
      <FormError error={sheet.error} />
      {data && (
        <>
          {overtime && (
            <p className="text-sm text-muted-foreground">
              Only time outside business hours: after hours (AH) and Sundays and public holidays
              (Sun/Pub). Use the This month and Last month buttons for an overtime claim.
            </p>
          )}
          {!overtime && (
            <p className="text-sm text-muted-foreground">
              Each entry is rounded up to {data.settings.roundingMinutes} minutes. Pay hours and
              billed hours are the rounded hours times the multiplier of each group (
              {data.settings.groups
                .map((g) => `${g.label} ${g.pay}x pay / ${g.bill}x billed`)
                .join(', ')}
              ). Billed hours count billable time only. These are today&rsquo;s values: each entry
              uses the ones that applied on its date.
            </p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-sm" aria-label="Days">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="border-r py-2 pr-2 pl-2 font-medium">Day</th>
                  <th className="border-r py-2 pr-2 pl-2 text-right font-medium">Logged</th>
                  <th className="border-r py-2 pr-2 pl-2 text-right font-medium">Rounded</th>
                  {!overtime && (
                    <th className="border-r py-2 pr-2 pl-2 text-right font-medium">Business</th>
                  )}
                  <th className="border-r py-2 pr-2 pl-2 text-right font-medium">After hours</th>
                  <th className="border-r py-2 pr-2 pl-2 text-right font-medium">
                    Sunday / holiday
                  </th>
                  <th className="border-r py-2 pr-2 pl-2 text-right font-medium">Pay hours</th>
                  <th className="py-2 pl-2 text-right font-medium">Billed hours</th>
                </tr>
              </thead>
              <tbody>
                {data.days.map((d) => (
                  <tr key={d.date}>
                    <td className="border-r py-2 pr-2 pl-2">
                      {label(d.date)}
                      {d.holiday && (
                        <span className="ml-2 text-xs text-muted-foreground">{d.holiday}</span>
                      )}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(d.rawMinutes)}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(d.roundedMinutes)}
                    </td>
                    {!overtime && (
                      <td className="border-r py-2 pr-2 pl-2 text-right">
                        {decimalHours(d.business)}
                      </td>
                    )}
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(d.afterHours)}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(d.sundayHoliday)}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(d.payMinutes)}
                    </td>
                    <td className="py-2 pl-2 text-right">{decimalHours(d.billedMinutes)}</td>
                  </tr>
                ))}
                {data.days.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-2.5 text-center text-muted-foreground">
                      No time logged in this period.
                    </td>
                  </tr>
                )}
              </tbody>
              {t && data.days.length > 0 && (
                <tfoot>
                  <tr className="border-t font-semibold">
                    <td className="border-r py-2 pr-2 pl-2">Total</td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(t.rawMinutes)}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(t.roundedMinutes)}
                    </td>
                    {!overtime && (
                      <td className="border-r py-2 pr-2 pl-2 text-right">
                        {decimalHours(t.business)}
                      </td>
                    )}
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(t.afterHours)}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(t.sundayHoliday)}
                    </td>
                    <td className="border-r py-2 pr-2 pl-2 text-right">
                      {decimalHours(t.payMinutes)}
                    </td>
                    <td className="py-2 pl-2 text-right">{decimalHours(t.billedMinutes)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {data.entries.length > 0 && (
            <details>
              <summary className="cursor-pointer text-sm font-medium">
                Entries ({data.entries.length})
              </summary>
              <div className="mt-2">
                <DataTable
                  tableKey="timesheet-entries"
                  ariaLabel="Entries"
                  rows={data.entries}
                  rowKey={(e, i) => `${e.id}-${i}`}
                  columns={ENTRY_COLUMNS}
                />
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
