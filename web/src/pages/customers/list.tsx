import { PlusLabel } from '@/components/plus-label';
import type { CompanySummary } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Search } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { useDebounced } from '@/lib/debounce';
import { navigate } from '@/lib/navigation';
import { BlockBadge } from './block-badge';
import { VipStar } from './vip-star';

function NewCompanyDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () =>
      api<{ id: string }>('/customers', { method: 'POST', body: JSON.stringify({ name }) }),
    onSuccess: async ({ id }) => {
      await queryClient.invalidateQueries({ queryKey: ['customers'] });
      onClose();
      navigate(`/customers/${id}`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <Dialog title="New company" onClose={onClose}>
      <form className="grid gap-2" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="company-name">Company name</Label>
          <Input
            id="company-name"
            required
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <FormError error={create.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={create.isPending}>
            <PlusLabel>company</PlusLabel>
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The Customers screen: every company with its email domains and number of contacts. */
export function CustomersPage() {
  const access = useAccess();
  const canManage = canAnywhere(access.data, 'customers.manage');
  const [text, setText] = useState('');
  const [archived, setArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const q = useDebounced(text.trim());
  const list = useQuery({
    queryKey: ['customers', { q, archived }],
    queryFn: () => {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (archived) params.set('archived', 'true');
      const qs = params.toString();
      return api<CompanySummary[]>(`/customers${qs ? `?${qs}` : ''}`);
    },
  });
  const companies = list.data ?? [];

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col content-start gap-2.5 p-2.5 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Customers</h1>
        {canManage && (
          <Button onClick={() => setCreating(true)}>
            <Plus /> New company
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-60 flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
          <Input
            aria-label="Search customers"
            placeholder="Search by company, domain, site, address or contact"
            className="pl-8"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => setArchived(e.target.checked)}
          />
          Show archived
        </label>
      </div>
      <FormError error={list.error} />
      {list.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : companies.length === 0 ? (
        <p className="rounded-md border p-4 text-center text-sm text-muted-foreground">
          {q ? 'No companies match your search.' : 'No companies yet.'}
        </p>
      ) : (
        <ul className="divide-y rounded-md border" aria-label="Companies">
          {companies.map((c) => (
            <li key={c.id}>
              <a
                href={`/customers/${c.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(`/customers/${c.id}`);
                }}
                className="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5 text-sm hover:bg-accent/50"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {c.name}
                    {c.archived && <Badge className="ml-2 text-muted-foreground">Archived</Badge>}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {c.domains.length ? c.domains.join(', ') : 'No email domains'}
                  </span>
                </span>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {c.blockStatus && <BlockBadge status={c.blockStatus} />}
                  {c.vipCount > 0 && (
                    <span className="flex items-center gap-1">
                      <VipStar /> {c.vipCount}
                    </span>
                  )}
                  {c.siteCount > 0 && (
                    <span>
                      {c.siteCount} {c.siteCount === 1 ? 'site' : 'sites'}
                    </span>
                  )}
                  <span>
                    {c.contactCount} {c.contactCount === 1 ? 'contact' : 'contacts'}
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {creating && <NewCompanyDialog onClose={() => setCreating(false)} />}
    </div>
  );
}
