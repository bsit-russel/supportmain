import { useUnsavedGuard } from '@/lib/unsaved';
import { PlusLabel } from '@/components/plus-label';
import type { TicketTypeAdminList } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';

const PATH = '/admin/ticket-types';

/** Add, rename, reorder and retire ticket types, for super admins. */
export function TicketTypesSettings() {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['admin-ticket-types'],
    queryFn: () => api<TicketTypeAdminList>(PATH),
  });
  const [newName, setNewName] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  const saved = (data: TicketTypeAdminList) => {
    queryClient.setQueryData(['admin-ticket-types'], data);
    // The pickers on tickets read the short list.
    void queryClient.invalidateQueries({ queryKey: ['ticket-types'] });
  };
  const send = useMutation({
    mutationFn: ({ path, method, body }: { path: string; method: string; body: unknown }) =>
      api<TicketTypeAdminList>(path, { method, body: JSON.stringify(body) }),
    onSuccess: saved,
  });
  const add = (name: string) =>
    send.mutate(
      { path: PATH, method: 'POST', body: { name } },
      { onSuccess: () => setNewName('') },
    );

  useUnsavedGuard(
    !!renaming && renaming.name.trim() !== list.data?.types.find((t) => t.id === renaming.id)?.name,
  );
  if (!list.data) return list.error ? <FormError error={list.error} /> : null;
  const active = list.data.types.filter((t) => !t.retired);
  const retired = list.data.types.filter((t) => t.retired);
  const move = (index: number, by: -1 | 1) => {
    const ids = active.map((t) => t.id);
    [ids[index], ids[index + by]] = [ids[index + by]!, ids[index]!];
    send.mutate({ path: `${PATH}/order`, method: 'PUT', body: { ids } });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (newName.trim()) add(newName.trim());
  };
  const rename = (e: FormEvent) => {
    e.preventDefault();
    if (!renaming || !renaming.name.trim()) return;
    send.mutate(
      { path: `${PATH}/${renaming.id}`, method: 'PATCH', body: { name: renaming.name.trim() } },
      { onSuccess: () => setRenaming(null) },
    );
  };

  return (
    <section className="grid gap-2.5 rounded-lg border p-2.5">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">Ticket types</h2>
        <p className="text-sm text-muted-foreground">
          The kinds of ticket agents can choose from. A retired type stays on its old tickets but is
          no longer offered.
        </p>
      </div>
      <ul className="grid divide-y rounded-md border" aria-label="Ticket types">
        {active.map((t, i) => (
          <li key={t.id} className="flex flex-wrap items-center gap-2 px-2 py-2 text-sm">
            {renaming?.id === t.id ? (
              <form onSubmit={rename} className="flex flex-1 items-center gap-2">
                <Input
                  aria-label={`New name for ${t.name}`}
                  autoFocus
                  maxLength={60}
                  value={renaming.name}
                  onChange={(e) => setRenaming({ id: t.id, name: e.target.value })}
                />
                <Button type="submit" size="sm" variant="save" disabled={send.isPending}>
                  Save
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(null)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <>
                <span className="flex-1 font-medium">{t.name}</span>
                <span className="text-xs text-muted-foreground">
                  {t.tickets} ticket{t.tickets === 1 ? '' : 's'}
                </span>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Move ${t.name} up`}
                  disabled={i === 0 || send.isPending}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Move ${t.name} down`}
                  disabled={i === active.length - 1 || send.isPending}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown />
                </Button>
                {t.builtIn ? (
                  <span className="text-xs text-muted-foreground">
                    Built in: for admins, managers and coordinators
                  </span>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setRenaming({ id: t.id, name: t.name })}
                    >
                      Rename
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={send.isPending}
                      onClick={() =>
                        send.mutate({
                          path: `${PATH}/${t.id}`,
                          method: 'PATCH',
                          body: { retired: true },
                        })
                      }
                    >
                      Retire
                    </Button>
                  </>
                )}
              </>
            )}
          </li>
        ))}
        {active.length === 0 && (
          <li className="px-2 py-2 text-sm text-muted-foreground">No ticket types.</li>
        )}
      </ul>

      <form onSubmit={submit} className="flex gap-2">
        <Input
          aria-label="New ticket type"
          placeholder="Add a type"
          maxLength={60}
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <Button type="submit" disabled={!newName.trim() || send.isPending}>
          <PlusLabel />
        </Button>
      </form>
      {list.data.suggestions.length > 0 && (
        <div className="grid gap-1">
          <label htmlFor="itil-type" className="text-sm text-muted-foreground">
            Or add a standard ITIL type
          </label>
          <Select
            id="itil-type"
            value=""
            disabled={send.isPending}
            onChange={(e) => e.target.value && add(e.target.value)}
          >
            <option value="">Choose one…</option>
            {list.data.suggestions.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </div>
      )}

      {retired.length > 0 && (
        <div className="grid gap-1">
          <h3 className="text-sm font-medium">Retired</h3>
          <ul className="grid divide-y rounded-md border" aria-label="Retired ticket types">
            {retired.map((t) => (
              <li key={t.id} className="flex items-center gap-2 px-2 py-2 text-sm">
                <span className="flex-1 text-muted-foreground">{t.name}</span>
                <span className="text-xs text-muted-foreground">
                  {t.tickets} ticket{t.tickets === 1 ? '' : 's'}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={send.isPending}
                  onClick={() =>
                    send.mutate({
                      path: `${PATH}/${t.id}`,
                      method: 'PATCH',
                      body: { retired: false },
                    })
                  }
                >
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <FormError error={send.error ?? list.error} />
    </section>
  );
}
