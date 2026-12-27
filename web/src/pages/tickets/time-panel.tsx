import type { TicketView, TimeEntryView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { formatMinutes } from '@/lib/time';
import { showMessage } from '@/lib/show-message';
import { cn } from '@/lib/utils';

const day = new Intl.DateTimeFormat('en-ZA', { weekday: 'short', day: 'numeric', month: 'short' });
const clock = new Intl.DateTimeFormat('en-ZA', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Time logged on the ticket. New time is logged from the reply and note box, so it always
 * comes with a message as its context; here it is only
 * listed, and the person who logged it can remove it.
 */
export function TimePanel({ ticket, userId }: { ticket: TicketView; userId: string }) {
  const queryClient = useQueryClient();
  const key = ['tickets', ticket.reference, 'time'];
  const entries = useQuery({
    queryKey: key,
    queryFn: () => api<TimeEntryView[]>(`/tickets/${ticket.reference}/time`),
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api<void>(`/tickets/${ticket.reference}/time/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tickets', ticket.reference] }),
  });

  const list = entries.data ?? [];
  const total = list.reduce((sum, e) => sum + e.durationMinutes, 0);

  return (
    <section className="grid gap-2" aria-label="Time">
      <div className="flex items-baseline justify-between">
        <h2 className="font-semibold">Time entries</h2>
        {list.length > 0 && (
          <span className="text-sm text-muted-foreground">{formatMinutes(total)} in total</span>
        )}
      </div>
      {list.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No time logged yet. Log time with a reply or note below.
        </p>
      )}
      {list.length > 0 && (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1 text-sm" aria-label="Time entries">
          {list.map((e) => {
            const s = new Date(e.startedAt);
            const f = new Date(e.endedAt);
            const overnight = s.toDateString() !== f.toDateString();
            return (
              <li
                key={e.id}
                className="flex min-w-0 items-start justify-between gap-2 rounded border px-2 py-1.5"
              >
                <span
                  className={cn('min-w-0', e.messageId && 'cursor-pointer hover:underline')}
                  role={e.messageId ? 'button' : undefined}
                  tabIndex={e.messageId ? 0 : undefined}
                  title={e.messageId ? 'Go to the message this time was logged with' : undefined}
                  onClick={() => e.messageId && showMessage(e.messageId)}
                  onKeyDown={(k) => {
                    if (e.messageId && (k.key === 'Enter' || k.key === ' ')) {
                      k.preventDefault();
                      showMessage(e.messageId);
                    }
                  }}
                >
                  <span className="block">
                    {day.format(s)}, {clock.format(s)} to {clock.format(f)}
                    {overnight && ` (${day.format(f)})`} · {formatMinutes(e.durationMinutes)}
                    {e.onSite && <span> · on-site</span>}
                    {e.travelKm ? <span> · {e.travelKm} km</span> : null}
                    {!e.billable && <span className="text-muted-foreground"> · not billable</span>}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {e.user.displayName}
                    {(e.context ?? e.note) && ` · ${e.context ?? e.note}`}
                  </span>
                </span>
                {e.user.id === userId && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={`Remove time ${clock.format(s)} to ${clock.format(f)}`}
                    disabled={remove.isPending}
                    onClick={() => {
                      if (window.confirm('Remove this time entry?')) remove.mutate(e.id);
                    }}
                  >
                    <Trash2 />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <FormError error={remove.error} />
    </section>
  );
}
