import { PlusLabel } from '@/components/plus-label';
import type { CompanyDetail, ContactView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Plus, ShieldCheck, Star, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Badge } from '@/components/ui/badge';
import { PageSave } from '@/components/page-save';
import { Button } from '@/components/ui/button';
import { ChoicePicker } from '@/components/choice-picker';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { CollapsibleSection } from '@/components/collapsible-section';
import { VipStar } from './vip-star';
import { Agreement } from './agreement';
import { BlockBadge } from './block-badge';
import { CompanySla } from './sla';
import { ContactPrivacy } from './privacy';
import { Sites } from './sites';

const call = (method: string, path: string, body?: unknown) =>
  api<unknown>(`/customers${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** A change through the customers API; afterwards the company and the list are reloaded. */
function useChange<T = void>(run: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['customers'] }),
  });
}

function ContactDialog({
  companyId,
  contact,
  onClose,
}: {
  companyId: string;
  contact?: ContactView;
  onClose: () => void;
}) {
  const [email, setEmail] = useState(contact?.email ?? '');
  const [name, setName] = useState(contact?.displayName ?? '');
  const [phone, setPhone] = useState(contact?.phone ?? '');
  const [vip, setVip] = useState(contact?.vip ?? false);
  const save = useChange(() =>
    contact
      ? call('PATCH', `/contacts/${contact.id}`, {
          displayName: name.trim() || null,
          phone: phone.trim() || null,
          vip,
        })
      : call('POST', `/${companyId}/contacts`, {
          email,
          displayName: name || undefined,
          phone: phone || undefined,
          vip,
        }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined, { onSuccess: onClose });
  };
  return (
    <Dialog title={contact ? 'Edit contact' : 'New contact'} onClose={onClose}>
      <form className="grid gap-2" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="contact-email">Email address</Label>
          <Input
            id="contact-email"
            type="email"
            required
            disabled={contact !== undefined}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="contact-name">Name</Label>
          <Input
            id="contact-name"
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="contact-phone">Phone</Label>
          <Input
            id="contact-phone"
            maxLength={50}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={vip} onChange={(e) => setVip(e.target.checked)} />
          VIP contact: their tickets get a star and a place in the VIP tickets view
        </label>
        <FormError error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant={contact ? 'save' : 'default'} disabled={save.isPending}>
            {contact ? 'Save' : <PlusLabel>contact</PlusLabel>}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function DetailsDialog({ company, onClose }: { company: CompanyDetail; onClose: () => void }) {
  const [name, setName] = useState(company.name);
  const [notes, setNotes] = useState(company.notes ?? '');
  const [billingContactId, setBillingContactId] = useState(company.billingContactId ?? '');
  const save = useChange(() =>
    call('PATCH', `/${company.id}`, {
      name: name.trim(),
      notes: notes.trim() || null,
      billingContactId: billingContactId || null,
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined, { onSuccess: onClose });
  };
  return (
    <Dialog title="Edit company" onClose={onClose}>
      <form className="grid gap-2" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="edit-company-name">Company name</Label>
          <Input
            id="edit-company-name"
            required
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="edit-company-notes">Notes</Label>
          <textarea
            id="edit-company-notes"
            rows={4}
            maxLength={5000}
            className="rounded-md border bg-background px-2 py-2 text-sm"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
        <ChoicePicker
          label="Primary billing contact"
          value={billingContactId}
          onChange={setBillingContactId}
          items={company.contacts.map((c) => ({
            id: c.id,
            displayName: c.displayName ? `${c.displayName} (${c.email})` : c.email,
          }))}
        />
        <FormError error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="save" disabled={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Domains({ company, canManage }: { company: CompanyDetail; canManage: boolean }) {
  const [domain, setDomain] = useState('');
  const [message, setMessage] = useState('');
  const add = useChange(() => call('POST', `/${company.id}/domains`, { domain }));
  const remove = useChange((id: string) => call('DELETE', `/${company.id}/domains/${id}`));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setMessage('');
    add.mutate(undefined, {
      onSuccess: (result) => {
        const linked = (result as { linkedContacts?: number } | undefined)?.linkedContacts ?? 0;
        setDomain('');
        if (linked > 0) {
          setMessage(
            `${linked} existing ${linked === 1 ? 'contact was' : 'contacts were'} linked.`,
          );
        }
      },
    });
  };
  return (
    <CollapsibleSection id="domains" title="Email domains" defaultOpen>
      <p className="text-xs text-muted-foreground">
        New tickets from these domains are filled in with this company. A domain belongs to one
        company.
      </p>
      {company.domains.length === 0 ? (
        <p className="text-sm text-muted-foreground">None yet.</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {company.domains.map((d) => (
            <li key={d.id}>
              <Badge className="gap-1.5 py-1 text-sm">
                {d.domain}
                {canManage && (
                  <button
                    type="button"
                    aria-label={`Remove ${d.domain}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(d.id)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {canManage && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
          <Input
            aria-label="New email domain"
            placeholder="example.co.za"
            className="max-w-64"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
          />
          <Button type="submit" variant="outline" disabled={!domain.trim() || add.isPending}>
            <PlusLabel>domain</PlusLabel>
          </Button>
        </form>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
      <FormError error={add.error ?? remove.error} />
    </CollapsibleSection>
  );
}

/** One company: its details, email domains and contacts, with VIP marking. */
export function CompanyPage({ id }: { id: string }) {
  const access = useAccess();
  const canManage = canAnywhere(access.data, 'customers.manage');
  const [editing, setEditing] = useState(false);
  const [contactDialog, setContactDialog] = useState<ContactView | 'new' | null>(null);
  const [privacy, setPrivacy] = useState<ContactView | null>(null);
  const canSeeData = access.data?.globalAdmin === true;
  const company = useQuery({
    queryKey: ['customers', 'company', id],
    queryFn: () => api<CompanyDetail>(`/customers/${id}`),
  });
  const archive = useChange((archived: boolean) => call('PATCH', `/${id}`, { archived }));
  const toggleVip = useChange((c: ContactView) =>
    call('PATCH', `/contacts/${c.id}`, { vip: !c.vip }),
  );

  const back = (
    <a
      href="/customers"
      onClick={(e) => {
        e.preventDefault();
        navigate('/customers');
      }}
      className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" /> All customers
    </a>
  );
  if (company.isPending) {
    return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  }
  if (company.isError || !company.data) {
    return (
      <div className="mx-auto grid w-full max-w-4xl gap-2 p-4">
        {back}
        <FormError error={company.error} />
      </div>
    );
  }
  const c = company.data;

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 p-2.5 sm:p-4">
      {back}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">
            {c.name}
            {c.archived && (
              <Badge className="ml-2 align-middle text-muted-foreground">Archived</Badge>
            )}
          </h1>
          {c.blockStatus && <BlockBadge status={c.blockStatus} banner />}
          {c.billingContactId && (
            <p className="mt-1 text-sm text-muted-foreground">
              Primary billing contact:{' '}
              {(() => {
                const b = c.contacts.find((x) => x.id === c.billingContactId);
                return b ? (b.displayName ?? b.email) : '';
              })()}
            </p>
          )}
          {c.notes && (
            <p className="mt-1 text-sm whitespace-pre-line text-muted-foreground">{c.notes}</p>
          )}
        </div>
        {canManage && (
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setEditing(true)}>
              Edit
            </Button>
            <Button
              variant="outline"
              disabled={archive.isPending}
              onClick={() => archive.mutate(!c.archived)}
            >
              {c.archived ? 'Restore' : 'Archive'}
            </Button>
          </div>
        )}
      </div>
      <FormError error={archive.error} />

      <Domains company={c} canManage={canManage} />
      <Sites company={c} canManage={canManage} />
      <CollapsibleSection
        id="contacts"
        title="Contacts"
        defaultOpen
        actions={
          canManage && (
            <Button variant="outline" onClick={() => setContactDialog('new')}>
              <Plus /> New contact
            </Button>
          )
        }
      >
        {c.contacts.length === 0 ? (
          <p className="rounded-md border p-4 text-center text-sm text-muted-foreground">
            No contacts yet. They are added when someone from this company logs a ticket.
          </p>
        ) : (
          <ul className="divide-y rounded-md border" aria-label="Contacts">
            {c.contacts.map((contact) => (
              <li
                key={contact.id}
                className="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5 text-sm"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {contact.vip && <VipStar className="mr-1 size-3.5" />}
                    {contact.displayName ?? contact.email}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {contact.displayName && `${contact.email} · `}
                    {contact.phone}
                  </span>
                  {contact.siteIds.length > 0 && (
                    <span className="block truncate text-xs text-muted-foreground">
                      Sites:{' '}
                      {contact.siteIds
                        .map((id) => c.sites.find((x) => x.id === id)?.name)
                        .filter(Boolean)
                        .join(', ')}
                    </span>
                  )}
                </span>
                <span className="flex gap-2">
                  {canSeeData && (
                    <Button variant="outline" onClick={() => setPrivacy(contact)}>
                      <ShieldCheck /> Personal data
                    </Button>
                  )}
                  {canManage && (
                    <span className="flex gap-2">
                      <Button
                        variant="outline"
                        aria-pressed={contact.vip}
                        disabled={toggleVip.isPending}
                        onClick={() => toggleVip.mutate(contact)}
                      >
                        <Star className={cn(contact.vip && 'fill-amber-400 text-amber-500')} />
                        {contact.vip ? 'VIP' : 'Mark VIP'}
                      </Button>
                      <Button variant="outline" onClick={() => setContactDialog(contact)}>
                        Edit
                      </Button>
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        <FormError error={toggleVip.error} />
      </CollapsibleSection>

      <PageSave>
        {canManage && <Agreement companyId={c.id} />}
        <CompanySla companyId={c.id} />
      </PageSave>

      {privacy && <ContactPrivacy contact={privacy} onClose={() => setPrivacy(null)} />}
      {editing && <DetailsDialog company={c} onClose={() => setEditing(false)} />}
      {contactDialog && (
        <ContactDialog
          companyId={c.id}
          contact={contactDialog === 'new' ? undefined : contactDialog}
          onClose={() => setContactDialog(null)}
        />
      )}
    </div>
  );
}
