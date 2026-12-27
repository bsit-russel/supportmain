import type {
  BillingCycle,
  FinanceAgreementInput,
  FinanceAgreementRow,
  FinanceOptions,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { ChoicePicker } from '@/components/choice-picker';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { parseMoney } from '@/lib/money';
import { CYCLE_WORDS, TYPE_WORDS } from '@/pages/finance/words';

const blank = (v: string) => (v.trim() === '' ? null : v.trim());

/** One customer's finance details. The agreement type, rate and blocks stay on the customer page. */
export function AgreementDialog({
  row,
  territories,
  companyTypes,
  onClose,
}: {
  row: FinanceAgreementRow;
  territories: readonly string[];
  companyTypes: readonly string[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const options = useQuery({
    queryKey: ['finance-options', row.companyId],
    queryFn: () => api<FinanceOptions>(`/finance/options/${row.companyId}`),
  });
  const [name, setName] = useState(row.name ?? '');
  const [amount, setAmount] = useState(
    row.amountCents === null ? '' : (row.amountCents / 100).toFixed(2),
  );
  const [cycle, setCycle] = useState<BillingCycle | ''>(row.billingCycle ?? '');
  const [start, setStart] = useState(row.dateStart ?? '');
  const [end, setEnd] = useState(row.dateEnd ?? '');
  const [cancelled, setCancelled] = useState(row.cancelled);
  const [siteId, setSiteId] = useState(row.siteId ?? '');
  const [departmentId, setDepartmentId] = useState(row.departmentId ?? '');
  const [subcontractor, setSubcontractor] = useState(row.subcontractor ?? '');
  const [territory, setTerritory] = useState(row.territory ?? '');
  const [prorate, setProrate] = useState(row.prorate);
  const [companyType, setCompanyType] = useState(row.companyType ?? '');
  const [override, setOverride] = useState(row.nextInvoiceOverride ?? '');

  const cents = amount.trim() === '' ? null : parseMoney(amount);
  const amountBad = amount.trim() !== '' && cents === null;
  const datesBad = start !== '' && end !== '' && end < start;
  const save = useMutation({
    mutationFn: () => {
      const body: FinanceAgreementInput = {
        name: blank(name),
        amountCents: cents,
        billingCycle: cycle || null,
        dateStart: start || null,
        dateEnd: end || null,
        cancelled,
        siteId: siteId || null,
        departmentId: departmentId || null,
        subcontractor: blank(subcontractor),
        territory: blank(territory),
        prorate,
        companyType: blank(companyType),
        nextInvoiceOverride: override || null,
      };
      return api<FinanceAgreementRow>(`/finance/agreements/${row.companyId}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['finance-agreements'] });
      onClose();
    },
  });
  const field = 'grid gap-1 text-sm';
  const o = options.data;

  return (
    <Dialog title={`Finance details: ${row.companyName}`} onClose={onClose} wide>
      <form
        className="grid gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!amountBad && !datesBad) save.mutate();
        }}
      >
        <p className="text-sm text-muted-foreground">
          Agreement type: <strong>{TYPE_WORDS[row.type]}</strong>. Change the type, hourly rate and
          blocks of hours on the{' '}
          <a className="underline" href={`/customers/${row.companyId}`}>
            customer’s page
          </a>
          .
        </p>
        <p className="text-sm text-muted-foreground">
          Primary billing contact: <strong>{row.contactName ?? 'not set'}</strong>. Choose it on the{' '}
          <a className="underline" href={`/customers/${row.companyId}`}>
            customer’s page
          </a>
          .
        </p>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className={field}>
            Agreement name
            <Input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className={field}>
            Amount
            <Input
              inputMode="decimal"
              value={amount}
              aria-invalid={amountBad}
              onChange={(e) => setAmount(e.target.value)}
            />
            {amountBad && (
              <span className="text-destructive">Enter an amount such as 1500.00.</span>
            )}
          </label>
          <label className={field}>
            Billing cycle
            <Select value={cycle} onChange={(e) => setCycle(e.target.value as BillingCycle | '')}>
              <option value="">Not set</option>
              {Object.entries(CYCLE_WORDS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </label>
          <label className={field}>
            Date start
            <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className={field}>
            Date end
            <Input
              type="date"
              value={end}
              min={start || undefined}
              aria-invalid={datesBad}
              onChange={(e) => setEnd(e.target.value)}
            />
            {datesBad && (
              <span className="text-destructive">The end can’t be before the start.</span>
            )}
          </label>
          <ChoicePicker
            label="Location"
            value={siteId}
            onChange={setSiteId}
            items={[
              ...(row.siteId && o && !o.sites.some((x) => x.id === row.siteId)
                ? [{ id: row.siteId, displayName: `${row.siteName} (archived)` }]
                : []),
              ...(o?.sites.map((x) => ({ id: x.id, displayName: x.name })) ?? []),
            ]}
          />
          <ChoicePicker
            label="Department"
            value={departmentId}
            onChange={setDepartmentId}
            items={o?.departments.map((d) => ({ id: d.id, displayName: d.name })) ?? []}
          />
          <label className={field}>
            Subcontractor
            <Input
              value={subcontractor}
              maxLength={200}
              onChange={(e) => setSubcontractor(e.target.value)}
            />
          </label>
          <label className={field}>
            Territory
            <Input
              list="finance-territories"
              value={territory}
              maxLength={100}
              onChange={(e) => setTerritory(e.target.value)}
            />
            <datalist id="finance-territories">
              {territories.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </label>
          <label className={field}>
            Company type
            <Input
              list="finance-company-types"
              value={companyType}
              maxLength={100}
              onChange={(e) => setCompanyType(e.target.value)}
            />
            <datalist id="finance-company-types">
              {companyTypes.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </label>
          <label className={field}>
            Next invoice date (override)
            <Input type="date" value={override} onChange={(e) => setOverride(e.target.value)} />
            <span className="text-muted-foreground">
              {row.nextInvoiceOn && !row.nextInvoiceOverride
                ? `Worked out from the start date and cycle: ${row.nextInvoiceOn}. Leave empty to keep it.`
                : 'Leave empty to work it out from the start date and billing cycle.'}
            </span>
          </label>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={prorate} onChange={(e) => setProrate(e.target.checked)} />
          Prorate the first and last invoice
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={cancelled}
            onChange={(e) => setCancelled(e.target.checked)}
          />
          Cancelled (otherwise the status follows the dates)
        </label>
        <FormError error={save.error ?? options.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="save" disabled={save.isPending || amountBad || datesBad}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
