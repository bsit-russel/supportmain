import type { TicketView } from '@supportmain/shared';
import { PRIORITY_LABELS, PRIORITY_STYLES } from '@/lib/tickets';
import { priorityNote, useNow, type SlaLevel } from '@/lib/sla';
import { cn } from '@/lib/utils';

export const SLA_TINT: Record<SlaLevel, string> = {
  ok: 'text-emerald-700 dark:text-emerald-300',
  amber: 'text-yellow-700 dark:text-yellow-200/90',
  red: 'text-orange-700 dark:text-orange-300',
  breached: 'text-red-700 dark:text-red-300',
  paused: 'text-muted-foreground',
  met: '',
  late: '',
};

/** The priority with the SLA time left beside it, such as "Medium (5h 17m left)". */
export function PriorityText({
  ticket,
  className,
  noteOnly = false,
}: {
  ticket: TicketView;
  className?: string;
  /** Just "(5h 17m left)", for places where the priority itself is a drop-down. */
  noteOnly?: boolean;
}) {
  const now = useNow();
  const note = priorityNote(ticket, now);
  return (
    <span className={className}>
      {!noteOnly && (
        <span className={cn('[overflow-wrap:normal]', PRIORITY_STYLES[ticket.priority])}>
          {PRIORITY_LABELS[ticket.priority]}
        </span>
      )}
      {note && !noteOnly && ' '}
      {note && (
        <span className={cn('text-[0.85em] [overflow-wrap:normal]', SLA_TINT[note.level])}>
          ({note.text})
        </span>
      )}
    </span>
  );
}
