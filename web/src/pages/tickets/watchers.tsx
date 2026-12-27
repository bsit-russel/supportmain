import type { AgentOption, TicketView, WatcherList } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { Eye, EyeOff, X } from 'lucide-react';
import { PersonPicker } from '@/components/person-picker';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';

/** Watcher changes waiting for the Save button. */
export interface WatcherDraft {
  add: AgentOption[];
  remove: string[];
  /** true: start watching, false: stop, null: leave as it is. */
  self: boolean | null;
}

export const NO_WATCHER_CHANGES: WatcherDraft = { add: [], remove: [], self: null };

export const watcherKey = (reference: string) => ['tickets', reference, 'watchers'];

/** Applies the drafted watcher changes, one after the other. */
export async function saveWatchers(
  reference: string,
  userId: string,
  draft: WatcherDraft,
): Promise<void> {
  const base = `/tickets/${reference}/watchers`;
  for (const p of draft.add) {
    await api(base, { method: 'POST', body: JSON.stringify({ userId: p.id }) });
  }
  for (const id of draft.remove) await api(`${base}/${id}`, { method: 'DELETE' });
  if (draft.self === true) await api(base, { method: 'POST', body: '{}' });
  if (draft.self === false) await api(`${base}/${userId}`, { method: 'DELETE' });
}

/**
 * Who follows the ticket. Anyone can watch or stop watching for themselves; people who can
 * change the ticket also add and remove others by typing a name. Whoever the ticket is
 * assigned to always follows it and can't stop while it is theirs.
 */
export function Watchers({
  ticket,
  draft,
  onDraft,
  readOnly,
}: {
  ticket: TicketView;
  draft: WatcherDraft;
  onDraft: (next: WatcherDraft) => void;
  readOnly: boolean;
}) {
  const list = useQuery({
    queryKey: watcherKey(ticket.reference),
    queryFn: () => api<WatcherList>(`/tickets/${ticket.reference}/watchers`),
  });
  const people = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<AgentOption[]>('/colleagues'),
    enabled: list.data?.canManage === true,
    staleTime: 60_000,
  });

  const data = list.data;
  if (!data) return <span className="text-sm text-muted-foreground">Loading…</span>;
  const shown = [
    ...data.watchers.filter((w) => !draft.remove.includes(w.id)),
    ...draft.add.map((p) => ({ id: p.id, displayName: p.displayName, assignee: false })),
  ];
  const ids = new Set(shown.map((w) => w.id));
  const choices = (people.data ?? []).filter((p) => !ids.has(p.id));
  const cancelled = ticket.status === 'cancelled';
  const locked = cancelled || readOnly;
  const watching = draft.self ?? data.watching;

  const remove = (id: string) => {
    if (draft.add.some((p) => p.id === id)) {
      onDraft({ ...draft, add: draft.add.filter((p) => p.id !== id) });
    } else {
      onDraft({ ...draft, remove: [...draft.remove, id] });
    }
  };
  const setSelf = (on: boolean) => onDraft({ ...draft, self: on === data.watching ? null : on });

  return (
    <div className="grid gap-2">
      {shown.length === 0 ? (
        <span className="text-sm text-muted-foreground">Nobody yet</span>
      ) : (
        <ul className="grid gap-1 text-sm">
          {shown.map((w) => (
            <li key={w.id} className="flex items-center justify-between gap-2">
              <span>
                {w.displayName}
                {w.assignee && <span className="text-muted-foreground"> · assigned</span>}
              </span>
              {data.canManage && !w.assignee && !locked && (
                <button
                  type="button"
                  aria-label={`Remove ${w.displayName} as a watcher`}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => remove(w.id)}
                >
                  <X className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!locked && (
        <div className="flex flex-wrap items-center gap-2">
          {watching ? (
            data.canStop && (
              <Button variant="outline" size="sm" onClick={() => setSelf(false)}>
                <EyeOff className="size-4" /> Stop watching
              </Button>
            )
          ) : (
            <Button variant="outline" size="sm" onClick={() => setSelf(true)}>
              <Eye className="size-4" /> Watch
            </Button>
          )}
        </div>
      )}
      {data.canManage && !locked && (
        <PersonPicker
          label="Add a watcher"
          placeholder="Add a watcher…"
          confirm
          people={choices}
          value={null}
          onPick={(p) => onDraft({ ...draft, add: [...draft.add, p] })}
        />
      )}
      {data.watching && !data.canStop && (
        <p className="text-xs text-muted-foreground">
          It is assigned to you, so you follow it until it is reassigned.
        </p>
      )}
    </div>
  );
}
