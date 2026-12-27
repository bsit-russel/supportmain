import type { CompanyDetail, CompanySummary, TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { PersonPicker } from '@/components/person-picker';
import { api } from '@/lib/api';
import { VipStar } from '@/pages/customers/vip-star';

/** The customer companies that can be chosen (archived ones aren't offered). */
function useCompanies() {
  return useQuery({
    queryKey: ['customers', { q: '', archived: false }],
    queryFn: () => api<CompanySummary[]>('/customers'),
    staleTime: 30_000,
  });
}

/**
 * Type-to-filter choice of a customer company, for project tickets (which belong to a company,
 * not to one requester). Uses the standard picker, so Tab completes the typed name.
 */
export function CompanyPicker({
  value,
  onPick,
  label = 'Company',
}: {
  value: { id: string; name: string } | null;
  onPick: (company: { id: string; name: string }) => void;
  label?: string;
}) {
  const companies = useCompanies();
  return (
    <PersonPicker
      label={label}
      placeholder="Type a company name…"
      people={(companies.data ?? []).map((c) => ({
        id: c.id,
        displayName: c.name,
        detail: c.domains.join(', ') || undefined,
      }))}
      value={value && { id: value.id, displayName: value.name }}
      onPick={(c) => onPick({ id: c.id, name: c.displayName })}
    />
  );
}

/**
 * Tick boxes for the company's contacts who get mail updates on a project ticket. Contacts
 * already chosen but no longer at the company still show, so they can be unticked.
 */
export function ContactsChooser({
  companyId,
  value,
  onChange,
  current = [],
  disabled = false,
}: {
  companyId: string;
  value: readonly string[];
  onChange: (ids: string[]) => void;
  /** The ticket's saved contacts, for names of any who have since left the company. */
  current?: TicketView['contacts'];
  disabled?: boolean;
}) {
  const company = useQuery({
    queryKey: ['customers', 'company', companyId],
    queryFn: () => api<CompanyDetail>(`/customers/${companyId}`),
  });
  const contacts: { id: string; email: string; displayName: string | null; vip?: boolean }[] = [
    ...(company.data?.contacts ?? []),
    ...current.filter(
      (c) => value.includes(c.id) && !(company.data?.contacts ?? []).some((k) => k.id === c.id),
    ),
  ];
  if (company.isPending) return <p className="text-sm text-muted-foreground">Loading contacts…</p>;
  if (contacts.length === 0) {
    return <p className="text-sm text-muted-foreground">This company has no contacts yet.</p>;
  }
  return (
    <ul className="grid gap-1 text-sm" aria-label="Mail contacts">
      {contacts.map((c) => (
        <li key={c.id}>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0"
              checked={value.includes(c.id)}
              disabled={disabled}
              onChange={(e) =>
                onChange(e.target.checked ? [...value, c.id] : value.filter((id) => id !== c.id))
              }
            />
            <span className="min-w-0">
              <span className="block break-words">
                {c.vip && <VipStar className="mr-1 size-3" />}
                {c.displayName ?? c.email}
              </span>
              {c.displayName && (
                <span className="block text-xs break-all text-muted-foreground">{c.email}</span>
              )}
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}
