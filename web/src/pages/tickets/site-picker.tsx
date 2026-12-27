import type { TicketSiteOption, TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';

/**
 * The site a ticket is about (optional): its customer's active sites, with the requester's own
 * first. Changes are drafted with the ticket's other properties and saved by the one Save
 * button. Someone who can't change the ticket just sees the site.
 */
export function SitePicker({
  ticket,
  value,
  disabled,
  onChange,
}: {
  ticket: TicketView;
  value: string | null;
  disabled: boolean;
  onChange: (id: string | null) => void;
}) {
  const hasCompany = ticket.company !== null;
  const options = useQuery({
    queryKey: [
      'tickets',
      ticket.reference,
      'site-options',
      ticket.company?.id,
      ticket.requester?.id,
    ],
    queryFn: () => api<TicketSiteOption[]>(`/tickets/${ticket.reference}/sites`),
    enabled: hasCompany && !disabled,
  });
  if (!hasCompany) {
    return <span className="text-sm text-muted-foreground">Choose a customer first</span>;
  }
  if (disabled) {
    return (
      <span className="text-sm">
        {ticket.site ? (
          <>
            <span className="block">{ticket.site.name}</span>
            <span className="block whitespace-pre-line text-muted-foreground">
              {ticket.site.address}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">None</span>
        )}
      </span>
    );
  }
  const list = options.data ?? [];
  const chosen =
    list.find((o) => o.id === value) ?? (ticket.site?.id === value ? ticket.site : null);
  return (
    <div className="grid gap-1">
      <Select
        aria-label="Site"
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
      >
        <option value="">No site</option>
        {value && !list.some((o) => o.id === value) && chosen && (
          <option value={chosen.id}>{chosen.name}</option>
        )}
        <SiteOptions sites={list} />
      </Select>
      {chosen && (
        <span className="whitespace-pre-line text-xs text-muted-foreground">{chosen.address}</span>
      )}
    </div>
  );
}

/** The choices of a site list: the requester's own first, apart from the customer's others. */
export function SiteOptions({ sites }: { sites: TicketSiteOption[] }) {
  const mine = sites.filter((o) => o.forRequester);
  const others = sites.filter((o) => !o.forRequester);
  return mine.length > 0 && others.length > 0 ? (
    <>
      <optgroup label="Requester’s sites">
        {mine.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </optgroup>
      <optgroup label="Other sites">
        {others.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </optgroup>
    </>
  ) : (
    sites.map((o) => (
      <option key={o.id} value={o.id}>
        {o.name}
      </option>
    ))
  );
}
