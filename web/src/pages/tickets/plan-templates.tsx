import type { ProjectTemplateSummary, TicketView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LayoutTemplate, Save, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';

const KEY = ['project-templates'];

/** Saved phase templates, shared by the whole organisation. */
export function useProjectTemplates(enabled = true) {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api<ProjectTemplateSummary[]>('/project-templates'),
    enabled,
  });
}

const counts = (t: ProjectTemplateSummary) =>
  `${t.phaseCount} phase${t.phaseCount === 1 ? '' : 's'}, ${t.subtaskCount} subtask${t.subtaskCount === 1 ? '' : 's'}`;

/**
 * "Save as template" and "Apply template" for a project's plan. A template keeps phase and
 * subtask names, their order and an optional "due N days after start", and never owners,
 * dates or booked time. Applying adds its phases at the end of the plan.
 */
export function TemplateButtons({
  ticket,
  hasPhases,
  applying,
  onApply,
}: {
  ticket: TicketView;
  hasPhases: boolean;
  /** The plan call is busy, or failed with this message. */
  applying: boolean;
  onApply: (templateId: string, done: () => void) => void;
}) {
  const [dialog, setDialog] = useState<'save' | 'apply' | null>(null);
  return (
    <>
      <span className="flex items-center gap-1">
        {hasPhases && (
          <Button type="button" size="sm" variant="outline" onClick={() => setDialog('save')}>
            <Save aria-hidden /> Save as template
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" onClick={() => setDialog('apply')}>
          <LayoutTemplate aria-hidden /> Apply template
        </Button>
      </span>
      {dialog === 'save' && <SaveDialog ticket={ticket} onClose={() => setDialog(null)} />}
      {dialog === 'apply' && (
        <ApplyDialog
          applying={applying}
          onApply={(id) => onApply(id, () => setDialog(null))}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}

function SaveDialog({ ticket, onClose }: { ticket: TicketView; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const save = useMutation({
    mutationFn: () =>
      api(`/tickets/${ticket.reference}/plan/templates`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: KEY });
      onClose();
    },
  });
  return (
    <Dialog title="Save as template" onClose={onClose}>
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <p className="text-sm text-muted-foreground">
          Saves this plan’s phases and subtasks for everyone to reuse. Only names, order and how
          many days after the ticket was made each subtask is due are kept (they count from the day
          the template is applied): no owners, dates or booked time.
        </p>
        <Input
          aria-label="Template name"
          placeholder="Template name, such as Office move"
          maxLength={100}
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <FormError error={save.error} />
        <div className="flex gap-2">
          <Button type="submit" variant="save" size="sm" disabled={save.isPending || !name.trim()}>
            Save template
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ApplyDialog({
  applying,
  onApply,
  onClose,
}: {
  applying: boolean;
  onApply: (id: string) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const templates = useProjectTemplates();
  const [deleting, setDeleting] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api(`/project-templates/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setDeleting(null);
      void queryClient.invalidateQueries({ queryKey: KEY });
    },
  });
  const list = templates.data ?? [];
  return (
    <Dialog title="Apply a template" onClose={onClose}>
      <div className="grid gap-2">
        <p className="text-sm text-muted-foreground">
          Adds the template’s phases and subtasks to the end of this plan. Due dates count from
          today.
        </p>
        <FormError error={templates.error ?? remove.error} />
        {templates.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No templates yet. Use “Save as template” on a plan to make one.
          </p>
        ) : (
          <ul className="grid gap-1">
            {list.map((t) => (
              <li key={t.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{t.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {counts(t)}
                    {t.createdByName && ` · saved by ${t.createdByName}`}
                  </span>
                </span>
                {deleting === t.id ? (
                  <>
                    <span className="text-xs">Delete it?</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(t.id)}
                    >
                      Delete
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setDeleting(null)}
                    >
                      Keep
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      disabled={applying}
                      onClick={() => onApply(t.id)}
                    >
                      Apply
                    </Button>
                    {t.canDelete && (
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        aria-label={`Delete template ${t.name}`}
                        title="Delete template"
                        onClick={() => setDeleting(t.id)}
                      >
                        <Trash2 />
                      </Button>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        <div>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
