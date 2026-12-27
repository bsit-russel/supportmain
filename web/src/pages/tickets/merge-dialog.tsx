import type { MergeTicketsResult, TicketView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { TimedConfirm } from '@/components/timed-confirm';
import { api } from '@/lib/api';
import { referenceLabel } from '@/lib/reference';
import { cn } from '@/lib/utils';

/**
 * Why these tickets can't be merged, or null when they can: two or more open service tickets
 * of the same customer (the same company, or with no company the same sender).
 */
export function mergeProblem(tickets: TicketView[]): string | null {
  if (tickets.length < 2) return 'Tick two or more tickets to merge them.';
  if (tickets.length > 20) return 'Merge at most 20 tickets at a time.';
  if (tickets.some((t) => t.kind !== 'service')) return 'Project tickets can’t be merged.';
  if (tickets.some((t) => t.status === 'cancelled' || t.mergedInto)) {
    return 'Cancelled and already merged tickets can’t be merged.';
  }
  if (tickets.every((t) => ['resolved', 'closed_no_response', 'merged'].includes(t.status))) {
    return 'Every ticked ticket is closed, so there is none to keep.';
  }
  const customer = (t: TicketView) =>
    t.company ? `c:${t.company.id}` : t.requester ? `r:${t.requester.id}` : '';
  const customers = new Set(tickets.map(customer));
  if (customers.size !== 1 || customers.has('')) {
    return 'Only tickets of the same customer can be merged.';
  }
  return null;
}

/** Pick the ticket to keep, then merge the others into it. */
export function MergeDialog({
  tickets,
  onClose,
  onDone,
}: {
  tickets: TicketView[];
  onClose: () => void;
  /** Called once the merge has gone through. */
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  // The oldest open ticket is the usual one to keep.
  const open = tickets.filter(
    (t) => !['resolved', 'closed_no_response', 'merged'].includes(t.status),
  );
  const oldest = [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  const [keep, setKeep] = useState(oldest?.reference ?? '');
  const merge = useMutation({
    mutationFn: () =>
      api<MergeTicketsResult>('/tickets-bulk/merge', {
        method: 'POST',
        body: JSON.stringify({ tickets: tickets.map((t) => t.reference), keep }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tickets'] });
      onDone();
      onClose();
    },
  });
  const others = tickets.length - 1;

  return (
    <TimedConfirm
      title={`Merge ${tickets.length} tickets`}
      confirmLabel={`Merge ${others} into the kept ticket`}
      pending={merge.isPending}
      error={merge.error}
      onConfirm={() => keep && merge.mutate()}
      onClose={onClose}
    >
      <p>Choose the ticket to keep. The others are closed and moved into it.</p>
      <fieldset className="grid gap-1" aria-label="Ticket to keep">
        {tickets.map((t) => {
          const closed = ['resolved', 'closed_no_response', 'merged'].includes(t.status);
          return (
            <label
              key={t.id}
              className={cn(
                'flex items-start gap-2 rounded-md border p-2',
                keep === t.reference && 'border-teal-600 bg-teal-600/10',
                closed && 'opacity-50',
              )}
            >
              <input
                type="radio"
                name="keep"
                className="mt-1"
                disabled={closed}
                checked={keep === t.reference}
                onChange={() => setKeep(t.reference)}
              />
              <span className="min-w-0">
                <span className="font-mono text-xs text-muted-foreground">
                  {referenceLabel(t.reference)}
                </span>
                <span className="block break-words">{t.subject}</span>
                {closed && <span className="text-xs">Closed: can’t be the one kept.</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <p className="text-muted-foreground">
        Messages, attachments, time, copied people and watchers move to the kept ticket, and each
        moved message says where it came from. The merged tickets are closed and can’t be changed,
        and customer replies to them land on the kept ticket.{' '}
        <strong className="text-foreground">This can’t be undone.</strong>
      </p>
    </TimedConfirm>
  );
}
