import type {
  Currency,
  DatedTimeField,
  HolidayView,
  TimeGroupKey,
  TimeRateChange,
  TimeSettingsView,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { PlusLabel } from '@/components/plus-label';
import { RateChanges } from '@/components/rate-changes';
import { SaveBar } from '@/components/save-bar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { canAnywhere, useAccess } from '@/lib/access';
import { CURRENCIES, formatMoney } from '@/lib/money';
import { today } from '@/lib/time';
import { api } from '@/lib/api';

const BLOCKS = [1, 5, 10, 15, 30, 60];
const dateLabel = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

type Draft = {
  roundingMinutes: number;
  /** Rand per kilometre and the low-balance percent, typed. */
  pricePerKm: string;
  blockWarn: string;
  currency: Currency;
  subtaskTimeRequired: boolean;
  groups: Record<TimeGroupKey, { pay: string; bill: string }>;
};

function toDraft(s: TimeSettingsView): Draft {
  const groups = {} as Draft['groups'];
  for (const g of s.groups) groups[g.key] = { pay: String(g.pay), bill: String(g.bill) };
  return {
    roundingMinutes: s.roundingMinutes,
    pricePerKm: (s.pricePerKmCents / 100).toFixed(2),
    blockWarn: String(s.blockWarnPercent),
    currency: s.currency,
    subtaskTimeRequired: s.subtaskTimeRequired,
    groups,
  };
}

const FIELD_LABELS: Record<DatedTimeField, string> = {
  rounding_minutes: 'Rounding block',
  business_pay: 'Business hours pay multiplier',
  business_bill: 'Business hours billing multiplier',
  after_hours_pay: 'After hours pay multiplier',
  after_hours_bill: 'After hours billing multiplier',
  sunday_holiday_pay: 'Sunday and holiday pay multiplier',
  sunday_holiday_bill: 'Sunday and holiday billing multiplier',
  price_per_km_cents: 'Travel price per kilometre',
};

function describeChange(c: TimeRateChange, currency: Currency): string {
  const show = (v: number) =>
    c.field === 'price_per_km_cents'
      ? formatMoney(v, currency)
      : c.field === 'rounding_minutes'
        ? `${v} min`
        : `${v / 100}x`;
  return `${FIELD_LABELS[c.field]}: ${show(c.value)} (before: ${show(c.previous)})`;
}

function TimeGroups({ editable }: { editable: boolean }) {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['time-settings'],
    queryFn: () => api<TimeSettingsView>('/timesheets/settings'),
  });
  const [draft, setEdited] = useState<Draft | null>(null);
  /** What the form showed when editing began: only values changed since are sent. */
  const [base, setBase] = useState<Draft | null>(null);
  const setDraft = (next: Draft | null) => {
    if (!next) setBase(null);
    else if (!draft && settings.data) setBase(toDraft(settings.data));
    setEdited(next);
  };
  /** The day changes to rates apply from; null means today. */
  const [from, setFrom] = useState<string | null>(null);
  const shown = draft ?? (settings.data ? toDraft(settings.data) : null);
  const bad =
    !!shown &&
    (Object.values(shown.groups).some((g) =>
      [g.pay, g.bill].some((v) => v.trim() === '' || !(Number(v) >= 0 && Number(v) <= 10)),
    ) ||
      shown.pricePerKm.trim() === '' ||
      !(Number(shown.pricePerKm) >= 0 && Number(shown.pricePerKm) <= 10000) ||
      shown.blockWarn.trim() === '' ||
      !Number.isInteger(Number(shown.blockWarn)) ||
      !(Number(shown.blockWarn) >= 0 && Number(shown.blockWarn) <= 100));
  const save = useMutation({
    mutationFn: (d: Draft) => {
      // Sending an untouched value could undo a change made or planned elsewhere.
      const was = base ?? d;
      const groups: Record<string, { pay?: number; bill?: number }> = {};
      for (const [key, v] of Object.entries(d.groups)) {
        const old = was.groups[key as TimeGroupKey];
        groups[key] = {
          ...(v.pay !== old.pay ? { pay: Number(v.pay) } : {}),
          ...(v.bill !== old.bill ? { bill: Number(v.bill) } : {}),
        };
      }
      return api<TimeSettingsView>('/timesheets/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...(d.roundingMinutes !== was.roundingMinutes
            ? { roundingMinutes: d.roundingMinutes }
            : {}),
          ...(d.pricePerKm !== was.pricePerKm
            ? { pricePerKmCents: Math.round(Number(d.pricePerKm) * 100) }
            : {}),
          blockWarnPercent: Number(d.blockWarn),
          currency: d.currency,
          ...(d.subtaskTimeRequired !== was.subtaskTimeRequired
            ? { subtaskTimeRequired: d.subtaskTimeRequired }
            : {}),
          ...(from ? { effectiveFrom: from } : {}),
          groups,
        }),
      });
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(['time-settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['timesheet'] });
      void queryClient.invalidateQueries({ queryKey: ['time-report'] });
      setDraft(null);
      setFrom(null);
    },
  });
  const remove = useMutation({
    mutationFn: (c: { field: string; from: string }) =>
      api<TimeSettingsView>(`/timesheets/settings/changes/${c.field}/${c.from}`, {
        method: 'DELETE',
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['time-settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['timesheet'] });
      void queryClient.invalidateQueries({ queryKey: ['time-report'] });
    },
  });
  if (!shown || !settings.data) return <FormError error={settings.error} />;
  const set = (key: TimeGroupKey, field: 'pay' | 'bill', value: string) =>
    setDraft({
      ...shown,
      groups: { ...shown.groups, [key]: { ...shown.groups[key], [field]: value } },
    });

  return (
    <section className="grid gap-2" aria-labelledby="time-groups-title">
      <h3 id="time-groups-title" className="font-medium">
        Time groups and rounding
      </h3>
      <p className="text-sm text-muted-foreground">
        Every minute logged belongs to one group. Business hours are the default hours in the SLA
        tab; everything else on a working day, and all of Saturday, is after hours. Pay is what
        payroll counts; billing is what customers are charged (and what block hours count down by).
        Each time entry is rounded up to the block below first.
      </p>
      <div className="overflow-x-auto">
        <table className="text-sm" aria-label="Time groups">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th className="py-2 pr-2.5 font-medium">Group</th>
              <th className="py-2 pr-2.5 font-medium">Pay multiplier</th>
              <th className="py-2 font-medium">Billing multiplier</th>
            </tr>
          </thead>
          <tbody>
            {settings.data.groups.map((g) => (
              <tr key={g.key} className="border-b">
                <td className="py-2 pr-2.5">{g.label}</td>
                {(['pay', 'bill'] as const).map((field) => (
                  <td key={field} className="py-2 pr-2.5">
                    <Input
                      className="w-24"
                      inputMode="decimal"
                      aria-label={`${g.label} ${field === 'pay' ? 'pay' : 'billing'} multiplier`}
                      value={shown.groups[g.key][field]}
                      disabled={!editable}
                      onChange={(e) => set(g.key, field, e.target.value)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <label className="flex items-center gap-2 text-sm">
        Round each time entry up to
        <Select
          aria-label="Rounding block"
          value={shown.roundingMinutes}
          disabled={!editable}
          onChange={(e) => setDraft({ ...shown, roundingMinutes: Number(e.target.value) })}
        >
          {BLOCKS.map((b) => (
            <option key={b} value={b}>
              {b} {b === 1 ? 'minute (no rounding)' : 'minutes'}
            </option>
          ))}
        </Select>
      </label>
      <label className="flex items-center gap-2 text-sm">
        Currency
        <Select
          aria-label="Currency"
          value={shown.currency}
          disabled={!editable}
          onChange={(e) => setDraft({ ...shown, currency: e.target.value as Currency })}
        >
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
        <span className="text-xs text-muted-foreground">
          Used for rates, amounts and travel; nothing is converted when it changes.
        </span>
      </label>
      <label className="flex items-center gap-2 text-sm">
        Travel price per kilometre ({shown.currency})
        <Input
          className="w-28"
          inputMode="decimal"
          aria-label="Travel price per kilometre"
          value={shown.pricePerKm}
          disabled={!editable}
          onChange={(e) => setDraft({ ...shown, pricePerKm: e.target.value })}
        />
      </label>
      <p className="-mt-2 text-xs text-muted-foreground">
        Agents enter the kilometres on an on-site time entry; travel is billed separately at this
        price, with no multiplier.
      </p>
      <label className="flex items-center gap-2 text-sm">
        Warn that a block of hours is running low at
        <Input
          className="w-20"
          inputMode="numeric"
          aria-label="Block hours warning percent"
          value={shown.blockWarn}
          disabled={!editable}
          onChange={(e) => setDraft({ ...shown, blockWarn: e.target.value })}
        />
        % left
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          aria-label="Time is compulsory when completing a project subtask"
          checked={shown.subtaskTimeRequired}
          disabled={!editable}
          onChange={(e) => setDraft({ ...shown, subtaskTimeRequired: e.target.checked })}
        />
        Make time spent compulsory when completing a project subtask
      </label>
      <p className="-mt-2 text-xs text-muted-foreground">
        Off by default. When on, a subtask can only be completed with more than 0 minutes logged.
      </p>
      {editable && (
        <label className="flex flex-wrap items-center gap-2 text-sm">
          Changes to rounding, multipliers and the price per km apply from
          <Input
            type="date"
            className="w-40"
            aria-label="Changes apply from"
            value={from ?? today(new Date())}
            onChange={(e) => setFrom(e.target.value || null)}
          />
          <span className="text-xs text-muted-foreground">
            Work done before that day keeps the old values.
          </span>
        </label>
      )}
      <RateChanges
        changes={(settings.data.changes ?? []).map((c) => ({
          key: `${c.field}-${c.from}`,
          from: c.from,
          text: describeChange(c, settings.data.currency),
          onRemove: editable ? () => remove.mutate(c) : undefined,
        }))}
        busy={remove.isPending}
      />
      <FormError error={remove.error} />
      {!editable && (
        <p className="text-sm text-muted-foreground">Only super admins can change these.</p>
      )}
      <FormError error={save.error} />
      {editable && (
        <SaveBar
          dirty={!!draft}
          pending={save.isPending}
          saved={save.isSuccess}
          disabled={bad}
          note={
            bad ? (
              <span className="text-sm text-destructive">
                Multipliers 0 to 10, price per km 0 or more, warning 0 to 100.
              </span>
            ) : null
          }
          onSave={() => draft && save.mutate(draft)}
          onUndo={() => {
            setDraft(null);
            setFrom(null);
          }}
        />
      )}
    </section>
  );
}

function Holidays() {
  const queryClient = useQueryClient();
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const key = ['holidays', year];
  const list = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ zaHolidays: boolean; holidays: HolidayView[] }>(`/timesheets/holidays?year=${year}`),
  });
  const changed = () => {
    void queryClient.invalidateQueries({ queryKey: ['holidays'] });
    void queryClient.invalidateQueries({ queryKey: ['timesheet'] });
    void queryClient.invalidateQueries({ queryKey: ['time-report'] });
  };
  const run = useMutation({
    mutationFn: (call: () => Promise<unknown>) => call(),
    onSuccess: changed,
  });
  const post = (path: string, method = 'POST', body?: unknown) =>
    api<unknown>(`/timesheets${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const za = list.data?.zaHolidays ?? true;

  async function importFile(file: File) {
    setNote(null);
    try {
      const result = (await post('/holidays/import', 'POST', { ics: await file.text() })) as {
        added: number;
        skipped: number;
      };
      setNote(`Added ${result.added}, skipped ${result.skipped} that were already holidays.`);
      changed();
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'That file could not be imported.');
    }
  }

  return (
    <section className="grid gap-2" aria-labelledby="holidays-title">
      <h3 id="holidays-title" className="font-medium">
        Public holidays
      </h3>
      <p className="text-sm text-muted-foreground">
        Holidays count as Sundays for timesheets (2x by default) and as closed days for SLA clocks
        that skip holidays. Super admins and managers can edit this list.
      </p>
      <label className="flex items-start gap-2 rounded-md border p-2">
        <input
          type="checkbox"
          role="switch"
          className="mt-1 size-4 accent-teal-600"
          checked={za}
          onChange={(e) => {
            // Read it now: a controlled box is put back to its old state once the handler ends.
            const enabled = e.target.checked;
            run.mutate(() => post('/holidays/za', 'PUT', { enabled }));
          }}
        />
        <span className="grid gap-0.5">
          <span className="text-sm font-medium">Use the South African public holidays</span>
          <span className="text-sm text-muted-foreground">
            Worked out for every year, including the Monday after a holiday that falls on a Sunday.
            Turn off to use only the days you add or import.
          </span>
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {[thisYear - 1, thisYear, thisYear + 1, thisYear + 2].map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </Select>
        <label className="text-sm">
          <span className="sr-only">Import a calendar file</span>
          <input
            type="file"
            accept=".ics,text/calendar"
            aria-label="Import a calendar file (.ics)"
            className="text-sm"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void importFile(file);
              e.target.value = '';
            }}
          />
        </label>
      </div>
      {note && (
        <p role="status" className="text-sm text-muted-foreground">
          {note}
        </p>
      )}
      <FormError error={list.error ?? run.error} />
      <ul className="grid gap-1" aria-label="Public holidays">
        {(list.data?.holidays ?? []).map((h) => {
          const off = h.removed || (h.source === 'za' && !za);
          return (
            <li
              key={`${h.source}-${h.date}`}
              className="flex items-center justify-between gap-2 rounded-md border px-2 py-2 text-sm"
            >
              <span className={off ? 'text-muted-foreground line-through' : undefined}>
                {dateLabel.format(new Date(`${h.date}T00:00:00Z`))} · {h.name}
                {h.source === 'added' && (
                  <span className="ml-2 text-xs text-muted-foreground">added</span>
                )}
              </span>
              {h.removed ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => run.mutate(() => post(`/holidays/${h.date}/restore`))}
                >
                  Restore
                </Button>
              ) : (
                !off && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Remove ${h.name}`}
                    onClick={() => run.mutate(() => post(`/holidays/${h.date}`, 'DELETE'))}
                  >
                    Remove
                  </Button>
                )
              )}
            </li>
          );
        })}
      </ul>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!date || !name.trim()) return;
          run.mutate(() => post('/holidays', 'POST', { date, name: name.trim() }), {
            onSuccess: () => {
              setDate('');
              setName('');
            },
          });
        }}
      >
        <Input
          type="date"
          aria-label="Holiday date"
          className="w-40"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <Input
          aria-label="Holiday name"
          placeholder="Name, for example Election Day"
          className="w-64"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" variant="outline" disabled={!date || !name.trim() || run.isPending}>
          <PlusLabel>holiday</PlusLabel>
        </Button>
      </form>
    </section>
  );
}

/** Admin, Time: the time groups and rounding, and the public-holiday calendar. */
export function TimeTab() {
  const access = useAccess();
  return (
    <div className="grid gap-8">
      <TimeGroups editable={canAnywhere(access.data, 'organisation.configure')} />
      <Holidays />
    </div>
  );
}
