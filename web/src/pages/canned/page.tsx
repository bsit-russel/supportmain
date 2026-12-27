import type { CannedResponseView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';
import { PLACEHOLDERS, useCannedResponses } from '@/lib/canned';

const TEXTAREA =
  'w-full rounded-md border border-input bg-background px-2 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30';

function ResponseDialog({
  existing,
  scope,
  onClose,
}: {
  existing: CannedResponseView | null;
  /** Where it was opened: shared responses are made in Admin, Mail, personal ones by each agent. */
  scope: Scope;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(existing?.title ?? '');
  const [body, setBody] = useState(existing?.body ?? '');
  const shared = existing?.shared ?? scope === 'shared';
  const save = useMutation({
    mutationFn: () =>
      existing
        ? api<CannedResponseView>(`/canned-responses/${existing.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ title, body }),
          })
        : api<CannedResponseView>('/canned-responses', {
            method: 'POST',
            body: JSON.stringify({ title, body, shared }),
          }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['canned-responses'] });
      onClose();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <Dialog title={existing ? 'Edit canned response' : 'New canned response'} onClose={onClose}>
      <form className="grid gap-2" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="canned-title">Title</Label>
          <Input
            id="canned-title"
            required
            maxLength={100}
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="canned-body">Text</Label>
          <textarea
            id="canned-body"
            required
            rows={8}
            className={TEXTAREA}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            Placeholders filled in when inserted: {PLACEHOLDERS.map((p) => p.token).join(', ')}.
          </p>
        </div>
        <FormError error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="save"
            disabled={save.isPending || !title.trim() || !body.trim()}
          >
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ResponseList({
  title,
  empty,
  items,
  onEdit,
  onDelete,
}: {
  title: string;
  empty: string;
  items: CannedResponseView[];
  onEdit: (r: CannedResponseView) => void;
  onDelete: (r: CannedResponseView) => void;
}) {
  return (
    <section className="grid gap-2">
      <h2 className="text-lg font-semibold">{title}</h2>
      {items.length === 0 ? (
        <p className="rounded-md border p-2.5 text-center text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y rounded-md border" aria-label={title}>
          {items.map((r) => (
            <li key={r.id} className="grid gap-1 px-2 py-2.5 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{r.title}</span>
                {r.editable ? (
                  <span className="flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => onEdit(r)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onDelete(r)}>
                      Delete
                    </Button>
                  </span>
                ) : (
                  <Badge>Read only</Badge>
                )}
              </div>
              <p className="line-clamp-3 whitespace-pre-wrap text-muted-foreground">{r.body}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

type Scope = 'shared' | 'personal';
/**
 * Canned responses of one kind. The shared ones (Admin, Mail) can be changed by whoever holds
 * the manage right; each agent's own are private to them (reply box and account page).
 */
export function CannedResponses({ scope }: { scope: Scope }) {
  const queryClient = useQueryClient();
  const responses = useCannedResponses();
  const [editing, setEditing] = useState<CannedResponseView | 'new' | null>(null);
  const remove = useMutation({
    mutationFn: (r: CannedResponseView) =>
      api<void>(`/canned-responses/${r.id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['canned-responses'] }),
  });
  const confirmDelete = (r: CannedResponseView) => {
    if (window.confirm(`Delete “${r.title}”?`)) remove.mutate(r);
  };
  const items = (responses.data ?? []).filter((r) => r.shared === (scope === 'shared'));
  const shared = scope === 'shared';

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {shared
            ? 'Saved replies everyone who works tickets can insert from the reply box. Only people who manage responses can change them.'
            : 'Saved replies only you can see. Insert them from the reply box on a ticket.'}
        </p>
        <Button onClick={() => setEditing('new')}>
          <Plus /> {shared ? 'New shared response' : 'New response'}
        </Button>
      </div>
      <FormError error={responses.error ?? remove.error} />
      {responses.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <ResponseList
          title={shared ? 'Shared with everyone' : 'My own'}
          empty={shared ? 'Nothing shared yet.' : 'You have no personal responses yet.'}
          items={items}
          onEdit={setEditing}
          onDelete={confirmDelete}
        />
      )}
      {editing && (
        <ResponseDialog
          key={editing === 'new' ? 'new' : editing.id}
          existing={editing === 'new' ? null : editing}
          scope={scope}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
