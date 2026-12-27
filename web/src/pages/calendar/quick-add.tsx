import { ListTodo, Ticket } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { NewTicketDialog } from '@/pages/tickets/new-ticket';
import { TaskDialog } from '@/pages/tickets/tasks';
import { isoDay } from './shared';

const when = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});
const pad = (n: number) => String(n).padStart(2, '0');

/** The next half-hour block after now (10:22 gives 10:30). */
export function nextHalfHour(now: Date): Date {
  const next = new Date(now);
  next.setSeconds(0, 0);
  next.setMinutes(Math.floor(next.getMinutes() / 30) * 30 + 30);
  return next;
}

/** A day clicked without a time starts at the next half hour if it is today, else at 09:00. */
function defaultStart(day: Date): Date {
  const now = new Date();
  if (isoDay(day) === isoDay(now)) return nextHalfHour(now);
  const start = new Date(day);
  start.setHours(9, 0, 0, 0);
  return start;
}

/**
 * The quick-add over the calendar: asks Task or Ticket, then opens that one's own small create box,
 * filled in with the day (and time) that was clicked, and stays on the calendar afterwards.
 */
export function QuickAdd({
  at,
  hasTime,
  onClose,
}: {
  at: Date;
  hasTime: boolean;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<'task' | 'ticket' | null>(null);
  if (kind === 'task') {
    return (
      <TaskDialog
        onClose={onClose}
        initialDue={{
          date: isoDay(at),
          time: hasTime ? `${pad(at.getHours())}:${pad(at.getMinutes())}` : null,
        }}
      />
    );
  }
  if (kind === 'ticket') {
    const start = hasTime ? new Date(at) : defaultStart(at);
    return <NewTicketDialog stay onClose={onClose} initialStart={start} />;
  }
  return (
    <Dialog title="Add to the calendar" onClose={onClose}>
      <div className="grid gap-2">
        <p className="text-sm text-muted-foreground">
          {when.format(at)}
          {hasTime && ` at ${pad(at.getHours())}:${pad(at.getMinutes())}`}
        </p>
        <div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" onClick={() => setKind('task')}>
            <ListTodo className="size-4" /> Task
          </Button>
          <Button type="button" variant="outline" onClick={() => setKind('ticket')}>
            <Ticket className="size-4" /> Ticket
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
