import type {
  CreateCustomerFromSenderRequest,
  GenericDomainsView,
  TicketView,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Building2, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import { CompanyPicker } from './project-customer';

/** The part of an email address after the @. */
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/**
 * What an email ticket needs beyond a normal one: who was copied in, which closed ticket it
 * follows up, a prompt to make a customer profile when the sender is not a known customer
 * (the catch-all), and Mark as spam.
 */
export function EmailSender({
  ticket,
  canWork,
  canManageCustomers,
  canMarkSpam,
}: {
  ticket: TicketView;
  canWork: boolean;
  canManageCustomers: boolean;
  /** Marking as spam is limited to the groups chosen in Admin, Settings, Visibility. */
  canMarkSpam: boolean;
}) {
  const [making, setMaking] = useState(false);
  const [linking, setLinking] = useState(false);
  const [spamming, setSpamming] = useState(false);
  const cancelled = ticket.status === 'cancelled';
  if (cancelled || (ticket.channel !== 'email' && !ticket.cc.length && !ticket.followUpOf)) {
    return null;
  }
  return (
    <section aria-label="Email" className="grid gap-2">
      {ticket.followUpOf && (
        <p className="text-sm">
          Follows up{' '}
          <a
            href={`/tickets/${ticket.followUpOf.reference}`}
            className="underline"
            onClick={(e) => {
              e.preventDefault();
              navigate(`/tickets/${ticket.followUpOf!.reference}`);
            }}
          >
            {ticket.followUpOf.reference}
          </a>
          , which was closed when the customer wrote again.
        </p>
      )}
      {ticket.cc.length > 0 && (
        <div className="text-sm">
          <p className="text-muted-foreground">Copied in (they get every reply)</p>
          <ul>
            {ticket.cc.map((c) => (
              <li key={c.email} className="break-all">
                {c.displayName ? `${c.displayName} ` : ''}
                <span className="text-muted-foreground">{c.email}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {ticket.unknownSender && ticket.requester && (
        <div className="grid gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50">
          <p>
            {ticket.requester.email} is not a known customer yet.
            {canManageCustomers
              ? ' Create their customer profile so their tickets are matched from now on.'
              : ' Ask someone who manages customers to create their profile.'}
          </p>
          {canManageCustomers && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" className="w-fit" onClick={() => setMaking(true)}>
                <UserPlus className="size-4" aria-hidden /> Create customer
              </Button>
              <Button variant="outline" className="w-fit" onClick={() => setLinking(true)}>
                <Building2 className="size-4" aria-hidden /> Add to existing customer
              </Button>
            </div>
          )}
        </div>
      )}
      {canWork && canMarkSpam && ticket.requester && (
        <div className="grid gap-2">
          {spamming ? (
            <SpamConfirm ticket={ticket} onKeep={() => setSpamming(false)} />
          ) : (
            <Button variant="outline" className="w-fit" onClick={() => setSpamming(true)}>
              <Ban className="size-4" aria-hidden /> Mark as spam
            </Button>
          )}
        </div>
      )}
      {linking && ticket.requester && (
        <LinkCustomer ticket={ticket} onClose={() => setLinking(false)} />
      )}
      {making && ticket.requester && (
        <CreateCustomer ticket={ticket} onClose={() => setMaking(false)} />
      )}
    </section>
  );
}

function SpamConfirm({ ticket, onKeep }: { ticket: TicketView; onKeep: () => void }) {
  const queryClient = useQueryClient();
  const spam = useMutation({
    mutationFn: () => api<TicketView>(`/tickets/${ticket.reference}/spam`, { method: 'POST' }),
    onSuccess: () => {
      navigate('/tickets');
      return queryClient.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
  return (
    <div className="grid gap-2 rounded-md border border-destructive/50 p-2">
      <p className="text-sm">
        Mark this as spam? {ticket.requester?.email} is blocked, so email from them makes no more
        tickets, and this ticket is cancelled (its customer details are removed). Admins can unblock
        them in Admin, Mail.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          className="bg-destructive text-white hover:bg-destructive/90"
          disabled={spam.isPending}
          onClick={() => spam.mutate()}
        >
          {spam.isPending ? 'Blocking…' : 'Yes, block and cancel'}
        </Button>
        <Button variant="outline" onClick={onKeep}>
          Keep it
        </Button>
      </div>
      <FormError error={spam.error} />
    </div>
  );
}

function CreateCustomer({ ticket, onClose }: { ticket: TicketView; onClose: () => void }) {
  const queryClient = useQueryClient();
  const email = ticket.requester!.email;
  const domain = domainOf(email);
  const [name, setName] = useState('');
  const [addDomain, setAddDomain] = useState(false);
  // Webmail domains (gmail.com...) can't belong to one customer, so no domain choice is offered.
  const generic = useQuery({
    queryKey: ['generic-domains'],
    queryFn: () => api<GenericDomainsView>('/mail/generic-domains'),
    staleTime: 60_000,
  });
  const webmail = !!domain && (generic.data?.domains ?? []).includes(domain);
  const create = useMutation({
    mutationFn: (body: CreateCustomerFromSenderRequest) =>
      api<TicketView>(`/tickets/${ticket.reference}/customer`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      await queryClient.invalidateQueries({ queryKey: ['companies'] });
      onClose();
    },
  });
  return (
    <Dialog title="Create customer" onClose={onClose}>
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim())
            create.mutate({ companyName: name.trim(), addDomain: addDomain && !webmail });
        }}
      >
        <p className="text-sm text-muted-foreground">
          Makes a customer company and puts {ticket.requester!.displayName ?? email} ({email}) in it
          as a contact.
        </p>
        <label className="grid gap-1 text-sm">
          {webmail ? 'Company or user' : 'Company name'}
          <Input autoFocus value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          {webmail && (
            <span className="text-xs text-muted-foreground">
              {email} is a webmail address, so only this exact address is matched. Use the
              business’s name, or the person’s own name if they work alone.
            </span>
          )}
        </label>
        {!webmail && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={addDomain}
              onChange={(e) => setAddDomain(e.target.checked)}
            />
            <span>
              Everyone who writes from @{domain} belongs to this customer
              <span className="block text-xs text-muted-foreground">
                Leave this off for webmail addresses such as gmail.com.
              </span>
            </span>
          </label>
        )}
        <FormError error={create.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!name.trim() || create.isPending}>
            Create customer
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function LinkCustomer({ ticket, onClose }: { ticket: TicketView; onClose: () => void }) {
  const queryClient = useQueryClient();
  const email = ticket.requester!.email;
  const [company, setCompany] = useState<{ id: string; name: string } | null>(null);
  const link = useMutation({
    mutationFn: (companyId: string) =>
      api<TicketView>(`/tickets/${ticket.reference}/customer/existing`, {
        method: 'POST',
        body: JSON.stringify({ companyId }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      await queryClient.invalidateQueries({ queryKey: ['companies'] });
      onClose();
    },
  });
  return (
    <Dialog title="Add to existing customer" onClose={onClose}>
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (company) link.mutate(company.id);
        }}
      >
        <p className="text-sm text-muted-foreground">
          Adds {ticket.requester!.displayName ?? email} ({email}) as a contact of the customer you
          pick. Their other tickets move with them, and email from this exact address is matched to
          the customer from now on, whatever its domain. This suits freelancers on webmail
          addresses.
        </p>
        <CompanyPicker label="Customer" value={company} onPick={setCompany} />
        <FormError error={link.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!company || link.isPending}>
            Add to customer
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
