import type { AgreementType, AgreementView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { CollapsibleSection } from '@/components/collapsible-section';
import { PlusLabel } from '@/components/plus-label';
import { RateChanges } from '@/components/rate-changes';
import { usePageSave } from '@/components/page-save';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { formatMinutes, today } from '@/lib/time';
import { formatMoney, parseMoney, useCurrency } from '@/lib/money';

const rateText = (cents: number | null, currency: Parameters<typeof formatMoney>[1]) =>
  cents === null ? 'no rate' : `${formatMoney(cents, currency)} an hour`;

const TYPES: { value: AgreementType; label: string; help: string }[] = [
  {
    value: 'ad_hoc',
    label: 'Ad hoc',
    help: 'Every hour is billable; work is quoted and paid for as it is done.',
  },
  {
    value: 'block_hours',
    label: 'Block hours',
    help: 'Prepaid blocks counted down by billed hours; time becomes billable once the blocks are used up.',
  },
  {
    value: 'managed',
    label: 'Managed',
    help: "Unlimited support: time doesn't start as billable, though an agent can still tick it.",
  },
];

/**
 * A customer's support agreement, hourly rate and blocks of hours.
 * Rates are finance information, so this is only shown to people who manage customers.
 * On-site and remote work use the same rate; travel is priced per kilometre in Admin, Time.
 */
export function Agreement({ companyId }: { companyId: string }) {
  return (
    <CollapsibleSection id="agreement" title="Support agreement and rate">
      <AgreementBody companyId={companyId} />
    </CollapsibleSection>
  );
}

function AgreementBody({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const currency = useCurrency();
  const key = ['agreement', companyId];
  const view = useQuery({
    queryKey: key,
    queryFn: () => api<AgreementView>(`/agreements/${companyId}`),
  });
  const [type, setType] = useState<AgreementType | null>(null);
  const [rate, setRate] = useState<string | null>(null);
  /** The day a changed rate applies from; null means today. */
  const [rateFrom, setRateFrom] = useState<string | null>(null);
  /** Months a block stays valid, typed; 0 means never expires. */
  const [validity, setValidity] = useState<string | null>(null);
  /** The automatic monthly allowance: hours per month, and the first month (YYYY-MM). */
  const [monthly, setMonthly] = useState<string | null>(null);
  const [monthlyStart, setMonthlyStart] = useState<string | null>(null);
  const [hours, setHours] = useState('');
  const [bought, setBought] = useState(() => today(new Date()));
  const [note, setNote] = useState('');

  const done = (saved: AgreementView) => {
    queryClient.setQueryData(key, saved);
    setType(null);
    setRate(null);
    setRateFrom(null);
    setValidity(null);
    setMonthly(null);
    setMonthlyStart(null);
  };
  const save = useMutation({
    mutationFn: (body: {
      type: AgreementType;
      hourlyRateCents?: number | null;
      blockValidityMonths: number | null;
      monthlyMinutes: number | null;
      monthlyFrom: string | null;
      rateFrom?: string;
    }) =>
      api<AgreementView>(`/agreements/${companyId}`, { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: done,
  });
  const add = useMutation({
    mutationFn: (body: { minutes: number; purchasedOn: string; note: string | null }) =>
      api<AgreementView>(`/agreements/${companyId}/blocks`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(key, saved);
      setHours('');
      setNote('');
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api<AgreementView>(`/agreements/${companyId}/blocks/${id}`, { method: 'DELETE' }),
    onSuccess: (saved) => queryClient.setQueryData(key, saved),
  });

  const removeRate = useMutation({
    mutationFn: (from: string) =>
      api<AgreementView>(`/agreements/${companyId}/rates/${from}`, { method: 'DELETE' }),
    onSuccess: (saved) => queryClient.setQueryData(key, saved),
  });

  const a = view.data;
  if (!a) return <FormError error={view.error} />;
  const shownType = type ?? a.type;
  const shownRate =
    rate ?? (a.hourlyRateCents === null ? '' : (a.hourlyRateCents / 100).toFixed(2));
  const rateCents = shownRate.trim() === '' ? null : parseMoney(shownRate);
  const rateBad = shownRate.trim() !== '' && rateCents === null;
  // 0 months means never expires (stored as no limit).
  const shownValidity =
    validity ?? (a.blockValidityMonths === null ? '0' : String(a.blockValidityMonths));
  const typedValidity = Number(shownValidity);
  const validityBad = !(
    shownValidity.trim() !== '' &&
    Number.isInteger(typedValidity) &&
    typedValidity >= 0 &&
    typedValidity <= 60
  );
  const validityMonths = typedValidity === 0 ? null : typedValidity;
  const shownNever = !validityBad && validityMonths === null;
  const shownMonthly =
    monthly ?? (a.monthlyMinutes === null ? '' : String(a.monthlyMinutes / 60).replace('.', ','));
  const shownStart =
    monthlyStart ?? (a.monthlyFrom ? a.monthlyFrom.slice(0, 7) : today(new Date()).slice(0, 7));
  const monthlyMinutes =
    shownMonthly.trim() === '' ? null : Math.round(Number(shownMonthly.replace(',', '.')) * 60);
  const monthlyBad =
    monthlyMinutes !== null &&
    (!(Number.isFinite(monthlyMinutes) && monthlyMinutes >= 1 && monthlyMinutes <= 600000) ||
      !/^\d{4}-\d{2}$/.test(shownStart));
  const dirty =
    type !== null ||
    rate !== null ||
    validity !== null ||
    monthly !== null ||
    monthlyStart !== null;
  const blockMinutes = Math.round(Number(hours.replace(',', '.')) * 60);
  const blockOk = Number.isFinite(blockMinutes) && blockMinutes >= 1 && blockMinutes <= 600000;

  return (
    <div className="grid gap-2 rounded-md border p-2 text-sm">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">
          Agreement type
          <Select
            aria-label="Agreement type"
            value={shownType}
            onChange={(e) => setType(e.target.value as AgreementType)}
          >
            {TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </label>
        <label className="grid gap-1">
          Hourly rate ({currency})
          <Input
            className="w-32"
            inputMode="decimal"
            aria-label="Hourly rate"
            value={shownRate}
            onChange={(e) => setRate(e.target.value)}
          />
        </label>
        {rate !== null && (
          <label className="grid gap-1">
            New rate applies from
            <Input
              type="date"
              className="w-40"
              aria-label="Rate applies from"
              value={rateFrom ?? today(new Date())}
              onChange={(e) => setRateFrom(e.target.value || null)}
            />
          </label>
        )}
        {shownType === 'block_hours' && (
          <div className="grid gap-1">
            <label className="grid gap-1">
              Blocks valid for (months, 0 = never expires)
              <Input
                className="w-28"
                inputMode="numeric"
                aria-label="Block validity in months, 0 for never"
                value={shownValidity}
                onChange={(e) => setValidity(e.target.value)}
              />
            </label>
            {shownNever && shownMonthly.trim() !== '' && (
              <p className="text-xs text-muted-foreground">
                Monthly hours that never expire add up every month and are never lost.
              </p>
            )}
          </div>
        )}
        {shownType === 'block_hours' && (
          <>
            <label className="grid gap-1">
              Hours added every month
              <Input
                className="w-28"
                inputMode="decimal"
                aria-label="Monthly hours"
                placeholder="None"
                value={shownMonthly}
                onChange={(e) => setMonthly(e.target.value)}
              />
            </label>
            {shownMonthly.trim() !== '' && (
              <label className="grid gap-1">
                Starting month
                <Input
                  type="month"
                  aria-label="Monthly hours start month"
                  value={shownStart}
                  onChange={(e) => setMonthlyStart(e.target.value)}
                />
              </label>
            )}
          </>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {TYPES.find((t) => t.value === shownType)?.help} The same rate applies to remote and on-site
        work; travel is billed separately per kilometre.
        {rate !== null && a.hourlyRateCents === null && a.rateChanges.length === 0
          ? ' A first rate dated today or earlier also covers earlier work.'
          : ''}
        {rateBad && <span className="text-destructive"> Enter the rate as a number.</span>}
      </p>
      <FormError error={save.error} />
      <AgreementSave
        dirty={dirty}
        invalid={rateBad || validityBad || monthlyBad}
        save={() =>
          save.mutateAsync({
            type: shownType,
            // Only when edited, so saving something else never changes the rate.
            ...(rate !== null ? { hourlyRateCents: rateCents } : {}),
            ...(rate !== null && rateFrom ? { rateFrom } : {}),
            blockValidityMonths: validityMonths,
            monthlyMinutes: shownType === 'block_hours' ? monthlyMinutes : null,
            monthlyFrom:
              shownType === 'block_hours' && monthlyMinutes !== null ? `${shownStart}-01` : null,
          })
        }
        undo={() => {
          setType(null);
          setRate(null);
          setRateFrom(null);
          setValidity(null);
          setMonthly(null);
          setMonthlyStart(null);
        }}
      />
      <RateChanges
        changes={a.rateChanges.map((c) => ({
          key: c.from,
          from: c.from,
          text: `${rateText(c.hourlyRateCents, currency)} (before: ${rateText(c.previous, currency)})`,
          onRemove: () => removeRate.mutate(c.from),
        }))}
        busy={removeRate.isPending}
      />
      <FormError error={removeRate.error} />

      {shownType === 'block_hours' && (
        <div className="grid gap-2 border-t pt-2">
          <p>
            Valid blocks: bought {formatMinutes(a.purchasedMinutes)}, used{' '}
            {formatMinutes(a.usedMinutes)}, <strong>left {formatMinutes(a.leftMinutes)}</strong>.
            Hours are billed hours (2 hours on a Sunday at 2x use 4). Time beyond the blocks is
            charged by the hour at the rate above.
            {a.expiredMinutes > 0 && ` ${formatMinutes(a.expiredMinutes)} expired unused.`}
          </p>
          {a.status && (
            <p role="status" className="text-amber-700 dark:text-amber-400">
              {a.status === 'used_up'
                ? 'The blocks are used up: new time is charged by the hour.'
                : 'The blocks are running low.'}
            </p>
          )}
          {a.blocks.length > 0 && (
            <ul className="divide-y rounded-md border" aria-label="Blocks bought">
              {a.blocks.map((b) => (
                <li key={b.id} className="flex items-center justify-between gap-2 px-2 py-2">
                  <span>
                    {formatMinutes(b.minutes)} on {b.purchasedOn}
                    <span className="text-muted-foreground">
                      {' · '}
                      {b.expired
                        ? `expired ${b.expiresOn}, ${formatMinutes(b.leftMinutes)} unused`
                        : `${formatMinutes(b.leftMinutes)} left${b.expiresOn ? `, valid to ${b.expiresOn}` : ', never expires'}`}
                    </span>
                    {b.automatic && (
                      <span className="text-muted-foreground"> · monthly allowance</span>
                    )}
                    {b.note && <span className="text-muted-foreground"> · {b.note}</span>}
                  </span>
                  {!b.automatic && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove the block bought on ${b.purchasedOn}`}
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(b.id)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1">
              Hours bought
              <Input
                className="w-24"
                inputMode="decimal"
                aria-label="Hours bought"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
              />
            </label>
            <label className="grid gap-1">
              Date
              <Input
                type="date"
                aria-label="Date bought"
                value={bought}
                onChange={(e) => setBought(e.target.value)}
              />
            </label>
            <label className="grid min-w-40 flex-1 gap-1">
              Note
              <Input
                aria-label="Block note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            <Button
              variant="outline"
              disabled={!blockOk || !bought || add.isPending}
              onClick={() =>
                add.mutate({
                  minutes: blockMinutes,
                  purchasedOn: bought,
                  note: note.trim() || null,
                })
              }
            >
              <PlusLabel>Block</PlusLabel>
            </Button>
          </div>
          <FormError error={add.error ?? remove.error} />
        </div>
      )}
      {a.hourlyRateCents !== null && shownType !== 'managed' && (
        <p className="text-xs text-muted-foreground">
          Billed at {formatMoney(a.hourlyRateCents, currency)} per billed hour.
        </p>
      )}
    </div>
  );
}

/** Reports the agreement's draft to the page's floating Save bar. */
function AgreementSave(props: {
  dirty: boolean;
  invalid: boolean;
  save: () => Promise<unknown>;
  undo: () => void;
}) {
  usePageSave('agreement', props);
  return null;
}
