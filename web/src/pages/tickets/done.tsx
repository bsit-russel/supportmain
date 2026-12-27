import type { TicketView } from '@supportmain/shared';
import { CircleCheck } from 'lucide-react';
import { CLOSED_STATUSES } from '@/lib/tickets';
import { cn } from '@/lib/utils';

/** Resolved or closed: the work is done. */
export const isDone = (t: TicketView) => CLOSED_STATUSES.includes(t.status);

/**
 * A ticket's subject on the Home calendar views: once it's resolved or closed it gets a tick
 * and a line through it, so nobody picks up finished work.
 */
export function TicketSubject({ ticket, className }: { ticket: TicketView; className?: string }) {
  const done = isDone(ticket);
  return (
    <span className={cn('flex min-w-0 items-center gap-1', className)}>
      {done && <CircleCheck className="size-3.5 shrink-0" aria-label="Done" />}
      <span className={cn('truncate', done && 'line-through opacity-70')}>{ticket.subject}</span>
    </span>
  );
}
