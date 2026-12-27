import { PlusLabel } from '@/components/plus-label';
import type { CompanyDetail, SiteView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MapPin, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { CollapsibleSection } from '@/components/collapsible-section';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';

const call = (method: string, path: string, body?: unknown) =>
  api<unknown>(`/customers${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function useChange<T = void>(run: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['customers'] }),
  });
}

const label = (c: { email: string; displayName: string | null }) => c.displayName ?? c.email;

function SiteDialog({
  company,
  site,
  onClose,
}: {
  company: CompanyDetail;
  site?: SiteView;
  onClose: () => void;
}) {
  const [name, setName] = useState(site?.name ?? '');
  const [address, setAddress] = useState(site?.address ?? '');
  const [notes, setNotes] = useState(site?.notes ?? '');
  const [chosen, setChosen] = useState<string[]>(site?.contacts.map((c) => c.id) ?? []);
  const [filter, setFilter] = useState('');
  const save = useChange(() => {
    const body = { name, address, notes: notes.trim() || null, contactIds: chosen };
    return site
      ? call('PATCH', `/sites/${site.id}`, body)
      : call('POST', `/${company.id}/sites`, body);
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined, { onSuccess: onClose });
  };
  const shown = company.contacts.filter((c) =>
    `${c.displayName ?? ''} ${c.email}`.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const toggle = (id: string) =>
    setChosen((now) => (now.includes(id) ? now.filter((x) => x !== id) : [...now, id]));
  return (
    <Dialog title={site ? 'Edit site' : 'New site'} onClose={onClose}>
      <form className="grid gap-2" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="site-name">Site name</Label>
          <Input
            id="site-name"
            required
            maxLength={200}
            placeholder="Head office"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="site-address">Address</Label>
          <textarea
            id="site-address"
            required
            rows={3}
            maxLength={1000}
            className="rounded-md border bg-background px-2 py-2 text-sm"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="site-notes">Notes (access, parking, opening hours)</Label>
          <textarea
            id="site-notes"
            rows={2}
            maxLength={5000}
            className="rounded-md border bg-background px-2 py-2 text-sm"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
        <fieldset className="grid gap-1">
          <legend className="text-sm font-medium">Contacts at this site (at least one)</legend>
          {company.contacts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Add a contact to this company first, then put them on the site.
            </p>
          ) : (
            <>
              {company.contacts.length > 8 && (
                <Input
                  aria-label="Filter contacts"
                  placeholder="Type to filter"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              )}
              <ul className="max-h-48 divide-y overflow-auto rounded-md border">
                {shown.map((c) => (
                  <li key={c.id}>
                    <label className="flex items-center gap-2 px-2 py-1.5 text-sm">
                      <input
                        type="checkbox"
                        checked={chosen.includes(c.id)}
                        onChange={() => toggle(c.id)}
                      />
                      <span className="truncate">
                        {label(c)}
                        {c.displayName && (
                          <span className="text-xs text-muted-foreground"> · {c.email}</span>
                        )}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </fieldset>
        <FormError error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={site ? 'save' : 'default'}
            disabled={save.isPending || chosen.length === 0}
          >
            {site ? 'Save' : <PlusLabel>site</PlusLabel>}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** A customer's sites: address, notes and the contacts linked to each. */
export function Sites({ company, canManage }: { company: CompanyDetail; canManage: boolean }) {
  const [dialog, setDialog] = useState<SiteView | 'new' | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const archive = useChange((s: SiteView) =>
    call('PATCH', `/sites/${s.id}`, { archived: !s.archived }),
  );
  const archivedCount = company.sites.filter((s) => s.archived).length;
  const sites = company.sites.filter((s) => showArchived || !s.archived);
  return (
    <CollapsibleSection
      id="sites"
      title="Sites"
      defaultOpen
      actions={
        canManage &&
        !company.archived && (
          <Button variant="outline" onClick={() => setDialog('new')}>
            <Plus /> New site
          </Button>
        )
      }
    >
      {sites.length === 0 ? (
        <p className="rounded-md border p-4 text-center text-sm text-muted-foreground">
          No sites yet. A site has its own address and at least one contact.
        </p>
      ) : (
        <ul className="divide-y rounded-md border" aria-label="Sites">
          {sites.map((s) => (
            <li key={s.id} className="grid gap-1 px-2 py-2.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 font-medium">
                  <MapPin className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{s.name}</span>
                  {s.archived && <Badge className="text-muted-foreground">Archived</Badge>}
                </span>
                {canManage && !company.archived && (
                  <span className="flex gap-2">
                    <Button variant="outline" onClick={() => setDialog(s)}>
                      Edit
                    </Button>
                    <Button
                      variant="outline"
                      disabled={archive.isPending}
                      onClick={() => archive.mutate(s)}
                    >
                      {s.archived ? 'Restore' : 'Archive'}
                    </Button>
                  </span>
                )}
              </div>
              <p className="whitespace-pre-line text-muted-foreground">{s.address}</p>
              {s.notes && (
                <p className="text-xs whitespace-pre-line text-muted-foreground">{s.notes}</p>
              )}
              <p className="text-xs text-muted-foreground">
                Contacts: {s.contacts.map(label).join(', ')}
              </p>
            </li>
          ))}
        </ul>
      )}
      {archivedCount > 0 && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
          />
          Show archived sites ({archivedCount})
        </label>
      )}
      <FormError error={archive.error} />
      {dialog && (
        <SiteDialog
          company={company}
          site={dialog === 'new' ? undefined : dialog}
          onClose={() => setDialog(null)}
        />
      )}
    </CollapsibleSection>
  );
}
