import { AlarmClock, CalendarClock, MapPin } from 'lucide-react';
import { createContext, useContext } from 'react';
import { navigate } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { canDrag, entryTitle, initials, KIND_STYLE, type Entry } from './shared';

/** True in a team or department view, where each entry says whose it is. */
export const ShowOwnerContext = createContext(false);

/** What dragging an entry does; absent when entries can't be moved (a colleague's calendar). */
export interface DragApi {
  /** Called as a drag starts, with how far down the entry (in minutes) it was picked up. */
  start: (entry: Entry, grabMinutes: number) => void;
  end: () => void;
}

/**
 * One entry on the calendar. Tickets open the ticket; a task asks the page to open it, since
 * what can be done with a task depends on whose calendar it is.
 */
export function EntryButton({
  entry,
  onOpenTask,
  drag,
  pixelsPerMinute,
  className,
  style,
  children,
}: {
  entry: Entry;
  onOpenTask: (entry: Entry) => void;
  drag?: DragApi;
  /** In the time grid: how tall a minute is, to work out where the entry was picked up. */
  pixelsPerMinute?: number;
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}) {
  const { item } = entry;
  const href = item.reference ? `/tickets/${item.reference}` : undefined;
  const movable = drag !== undefined && canDrag(entry);
  return (
    <a
      href={href ?? '#'}
      draggable={movable}
      onDragStart={(e) => {
        if (!movable) return;
        const box = e.currentTarget.getBoundingClientRect();
        const grab = pixelsPerMinute ? Math.max(0, (e.clientY - box.top) / pixelsPerMinute) : 0;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', item.key);
        drag.start(entry, grab);
      }}
      onDragEnd={() => drag?.end()}
      onClick={(e) => {
        e.preventDefault();
        if (href) navigate(href);
        else onOpenTask(entry);
      }}
      className={cn(
        'rounded px-1.5 hover:opacity-90',
        movable && 'cursor-grab active:cursor-grabbing',
        KIND_STYLE[item.kind],
        className,
      )}
      style={style}
      title={entryTitle(entry)}
      data-kind={item.kind}
    >
      {children}
    </a>
  );
}

/** A small icon before a task's text: an alarm clock for a reminder, a calendar for a due date. */
export function EntryIcon({ entry }: { entry: Entry }) {
  if (entry.item.why === 'reminder')
    return <AlarmClock className="size-3 shrink-0" aria-label="Reminder" />;
  if (entry.item.kind === 'site_visit')
    return <MapPin className="size-3 shrink-0" aria-label="Site visit" />;
  if (entry.item.kind === 'task')
    return <CalendarClock className="size-3 shrink-0" aria-label="Due" />;
  return null;
}

/** The icon, then "Due ·" for tickets, then the title, centred on one line. */
export function EntryLabel({ entry, className }: { entry: Entry; className?: string }) {
  const showOwner = useContext(ShowOwnerContext);
  return (
    <span className={cn('flex min-w-0 items-center gap-1', className)}>
      {showOwner && entry.item.owner.name && (
        <span
          className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-black/15 px-0.5 text-[9px] font-semibold leading-none"
          aria-label={entry.item.owner.name}
        >
          {initials(entry.item.owner.name)}
        </span>
      )}
      <EntryIcon entry={entry} />
      <span className="truncate">
        {dueMark(entry)}
        {entry.item.visit ? `${entry.item.visit.site} · ` : ''}
        {entry.item.title}
      </span>
    </span>
  );
}

/** "Due" marks a ticket that is on the calendar for its due time rather than a booked slot. */
export const dueMark = (entry: Entry) =>
  entry.item.why === 'due' || entry.item.why === 'subtask' ? 'Due · ' : '';
