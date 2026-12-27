import type { PersonalTaskView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { TASKS_KEY } from '@/lib/reminders';
import { isoDay, type Entry } from './shared';

const when = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});
const dayOnly = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});
const pad = (n: number) => String(n).padStart(2, '0');

/** A drop that would move an entry: what, and where to. */
export interface PendingMove {
  entry: Entry;
  start: Date;
  end: Date;
}

const describe = (entry: Entry, at: Date) => (entry.day ? dayOnly.format(at) : when.format(at));

/**
 * Asks before anything moves, so a stray drag changes nothing. A booked ticket slot that now
 * ends after the ticket's due time also asks whether to push the due time out; by default it
 * is left alone.
 */
export function RescheduleDialog({ move, onClose }: { move: PendingMove; onClose: () => void }) {
  const { entry, start, end } = move;
  const { item } = entry;
  const queryClient = useQueryClient();
  const due = item.dueAt ? new Date(item.dueAt) : null;
  // The due time is only touched on request: when the booking now ends after it, or moves to
  // another day, the person is asked whether to move it too.
  const shifted = start.getTime() - entry.start.getTime();
  const askDue =
    item.why === 'scheduled' &&
    due !== null &&
    (end > due || isoDay(start) !== isoDay(entry.start));
  const newDue = due ? (end > due ? end : new Date(due.getTime() + shifted)) : null;
  const [pushDue, setPushDue] = useState(false);

  const save = useMutation({
    mutationFn: async () => {
      if (item.kind === 'task') {
        const id = item.key.split(':')[0]!;
        const body =
          item.why === 'reminder'
            ? { remindAt: start.toISOString() }
            : {
                dueDate: isoDay(start),
                dueTime: entry.day ? null : `${pad(start.getHours())}:${pad(start.getMinutes())}`,
                // The reminder moves with the task, so the alert still comes at the same point.
                ...(item.remindAt
                  ? {
                      remindAt: new Date(
                        new Date(item.remindAt).getTime() +
                          (start.getTime() - entry.start.getTime()),
                      ).toISOString(),
                    }
                  : {}),
              };
        await api<PersonalTaskView>(`/my-tasks/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
        return;
      }
      if (item.why === 'booked') {
        // A booked subtask slot: the same booking, moved. Its reminder is "N minutes before",
        // so it moves with it and is due again.
        const [subtask] = item.key.split(':');
        await api(`/tickets/${item.reference}/plan/subtasks/${subtask}/booking`, {
          method: 'PUT',
          body: JSON.stringify({
            booking: {
              start: start.toISOString(),
              end: end.toISOString(),
              remindMinutes: item.remindMinutes,
            },
          }),
        });
        return;
      }
      await api(`/tickets/${item.reference}/assign`, {
        method: 'POST',
        body: JSON.stringify({ schedule: { start: start.toISOString(), end: end.toISOString() } }),
      });
      if (askDue && pushDue && newDue) {
        await api(`/tickets/${item.reference}`, {
          method: 'PATCH',
          body: JSON.stringify({ dueAt: newDue.toISOString() }),
        });
      }
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['calendar'] }),
        queryClient.invalidateQueries({ queryKey: TASKS_KEY }),
        queryClient.invalidateQueries({ queryKey: ['tickets'] }),
        queryClient.invalidateQueries({ queryKey: ['project-subtasks'] }),
      ]),
    onSuccess: onClose,
  });

  return (
    <Dialog title="Move this?" onClose={onClose}>
      <div className="grid gap-2">
        <p className="break-words">
          Move <span className="font-medium">“{item.title}”</span> from{' '}
          <span className="font-medium">{describe(entry, entry.start)}</span> to{' '}
          <span className="font-medium">{describe(entry, start)}</span>?
        </p>
        {askDue && due && newDue && (
          <fieldset className="grid gap-1.5 rounded-md border p-2 text-sm">
            <legend className="px-1 text-muted-foreground">
              The ticket is due {when.format(due)}. Move that too?
            </legend>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="due"
                checked={!pushDue}
                onChange={() => setPushDue(false)}
              />
              Keep the due time
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="due" checked={pushDue} onChange={() => setPushDue(true)} />
              Also move the due time to {when.format(newDue)}
            </label>
          </fieldset>
        )}
        <FormError error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? 'Moving…' : 'Move'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
