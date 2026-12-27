import type { AgentOption, AuthUser, PersonalTaskView, TreeNodeView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PersonPicker } from '@/components/person-picker';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { PlusLabel } from '@/components/plus-label';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { TASKS_KEY } from '@/lib/reminders';
import { cn } from '@/lib/utils';
import { TaskDialog } from '@/pages/tickets/tasks';
import { ShowOwnerContext, type DragApi } from './entry-link';
import { WeekView } from './five-day';
import { MonthView, monthRange } from './month';
import { nextHalfHour, QuickAdd } from './quick-add';
import { RescheduleDialog, type PendingMove } from './reschedule';
import {
  addDays,
  clock,
  isoDay,
  mondayOf,
  movedTo,
  SNAP_MINUTES,
  startOfDay,
  useCalendar,
  type DropPreview,
  type DropTarget,
  type Entry,
} from './shared';

/** What the picker beside the person box can show: one person, or a group together. */
type Scope = 'person' | 'team' | 'department' | 'division';
const SCOPES: { id: Scope; label: string }[] = [
  { id: 'person', label: 'Person' },
  { id: 'team', label: 'Team' },
  { id: 'department', label: 'Department' },
  { id: 'division', label: 'Division' },
];

type View = 'week' | 'month';
const VIEWS: { id: View; label: string }[] = [
  { id: 'week', label: '5-day' },
  { id: 'month', label: 'Month' },
];
const VIEW_KEY = 'supportmain.calendar-view-2';
const WEEKENDS_KEY = 'supportmain.calendar-weekends';

function remembered<T>(key: string, fallback: T, valid: (v: string) => boolean): T {
  try {
    const saved = localStorage.getItem(key);
    return saved !== null && valid(saved) ? (saved as T) : fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered this time.
  }
}

const rangeFormat = new Intl.DateTimeFormat('en-ZA', { day: 'numeric', month: 'short' });
const monthFormat = new Intl.DateTimeFormat('en-ZA', { month: 'long', year: 'numeric' });
const dayFormat = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

/** What a task on the calendar says, for someone who can't edit it (a colleague's task). */
function TaskPeek({ entry, onClose }: { entry: Entry; onClose: () => void }) {
  return (
    <Dialog title="Task" onClose={onClose}>
      <div className="grid gap-2">
        <p className="break-words font-medium">{entry.item.title}</p>
        <p className="text-sm text-muted-foreground">
          Due {dayFormat.format(entry.start)}
          {entry.item.allDay ? '' : ` at ${clock.format(entry.start)}`}. Only its owner can change
          it.
        </p>
        <div className="flex justify-end">
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * The Calendar page: what a person has coming up, as five days (Monday to Friday, weekends
 * on request) or a month. Anyone who works tickets can look at a colleague's calendar, like
 * their tickets and tasks. It only shows things; changes are made on the ticket or task.
 *
 * Kinds that don't exist yet (recurring tasks, site visits) arrive from the same endpoint and
 * already have their colour; nothing here needs to change for them.
 */
export function CalendarPage({ user }: { user: AuthUser }) {
  const me: AgentOption = { id: user.id, displayName: user.displayName };
  const [viewing, setViewing] = useState<AgentOption>(me);
  const [scope, setScope] = useState<Scope>('person');
  const [nodeId, setNodeId] = useState<string | null>(null);
  const group = scope !== 'person';
  const mine = !group && viewing.id === user.id;
  const [view, setView] = useState<View>(() =>
    remembered<View>(VIEW_KEY, 'week', (v) => v === 'week' || v === 'month'),
  );
  const [weekends, setWeekends] = useState(
    () => remembered<string>(WEEKENDS_KEY, 'off', (v) => v === 'on' || v === 'off') === 'on',
  );
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // The first day of what is shown: a Monday for a week, the 1st for a month.
  const [anchor, setAnchor] = useState(() => startOfDay(new Date()));
  const [openEntry, setOpenEntry] = useState<Entry | null>(null);
  const [preview, setPreview] = useState<DropPreview | null>(null);
  const [pending, setPending] = useState<PendingMove | null>(null);
  const [adding, setAdding] = useState<{ at: Date; hasTime: boolean } | null>(null);
  const dragged = useRef<{ entry: Entry; grab: number } | null>(null);
  const drag = useMemo<DragApi>(
    () => ({
      start: (entry, grab) => {
        dragged.current = { entry, grab };
      },
      end: () => {
        dragged.current = null;
        setPreview(null);
      },
    }),
    [],
  );
  /** Something was dropped on a day (and, in the time grid, a time): ask before moving it. */
  const snapped = (held: { entry: Entry; grab: number }, pointerMinutes: number | null) =>
    pointerMinutes === null
      ? null
      : Math.min(
          24 * 60 - SNAP_MINUTES,
          Math.max(
            0,
            Math.round((pointerMinutes - (held.entry.day ? 0 : held.grab)) / SNAP_MINUTES) *
              SNAP_MINUTES,
          ),
        );
  /** Shows where the dragged entry would land (the snapped slot, or the day). */
  const hovered = (day: Date, pointerMinutes: number | null) => {
    const held = dragged.current;
    if (!held) return;
    const minutes = held.entry.day ? null : snapped(held, pointerMinutes);
    const next: DropPreview = {
      iso: isoDay(day),
      startMinutes: minutes,
      length: (held.entry.end.getTime() - held.entry.start.getTime()) / 60_000,
    };
    setPreview((p) =>
      p && p.iso === next.iso && p.startMinutes === next.startMinutes && p.length === next.length
        ? p
        : next,
    );
  };
  const dropped = (day: Date, pointerMinutes: number | null) => {
    const held = dragged.current;
    dragged.current = null;
    setPreview(null);
    if (!held) return;
    const minutes = snapped(held, pointerMinutes);
    const target: DropTarget = { day, minutes };
    const moved = movedTo(held.entry, target);
    const same =
      held.entry.day !== null
        ? isoDay(moved.start) === held.entry.day
        : moved.start.getTime() === held.entry.start.getTime();
    if (same) return;
    setPending({ entry: held.entry, ...moved });
  };

  const tree = useQuery({
    queryKey: ['calendar-tree'],
    queryFn: () => api<TreeNodeView[]>('/tree'),
    enabled: group,
    staleTime: 60_000,
  });
  const nodes = (tree.data ?? [])
    .filter((n) => n.kind === scope)
    .map((n) => ({
      id: n.id,
      label:
        n.kind === 'team'
          ? `${tree.data?.find((p) => p.id === n.parentId)?.name ?? ''} › ${n.name}`.replace(
              /^ › /,
              '',
            )
          : n.name,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const node = group ? (nodes.find((n) => n.id === nodeId) ?? null) : null;

  const people = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<AgentOption[]>('/colleagues'),
    retry: false,
  });

  const weekStart = mondayOf(anchor);
  const days = Array.from({ length: weekends ? 7 : 5 }, (_, i) => addDays(weekStart, i));
  const weeks = monthRange(anchor.getFullYear(), anchor.getMonth());
  const from = view === 'week' ? weekStart : weeks[0]![0]!;
  const to = addDays(
    view === 'week' ? addDays(weekStart, 7) : weeks.at(-1)![6]!,
    view === 'week' ? 0 : 1,
  );
  const calendar = useCalendar(
    group ? { nodeId: node?.id ?? null } : { userId: viewing.id },
    from,
    to,
  );

  // For editing my own tasks from the calendar.
  const myTasks = useQuery({
    queryKey: TASKS_KEY,
    queryFn: () => api<PersonalTaskView[]>('/my-tasks'),
    enabled: openEntry?.item.kind === 'task' && mine,
  });
  const ownTask = openEntry
    ? myTasks.data?.find((t) => `${t.id}:task` === openEntry.item.key)
    : undefined;

  const move = (by: number) =>
    setAnchor((a) =>
      view === 'week' ? addDays(a, by * 7) : new Date(a.getFullYear(), a.getMonth() + by, 1),
    );
  const choose = (v: View) => {
    setView(v);
    remember(VIEW_KEY, v);
  };
  const heading =
    view === 'week'
      ? `${rangeFormat.format(days[0]!)} – ${rangeFormat.format(days.at(-1)!)} ${days.at(-1)!.getFullYear()}`
      : monthFormat.format(anchor);

  return (
    <div className="grid w-full content-start gap-2 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">
          {group
            ? `${node ? node.label : 'Team'} calendar`
            : mine
              ? 'Calendar'
              : `${viewing.displayName}’s calendar`}
        </h1>
        <div className="flex items-center gap-2">
          {mine && (
            <Button
              type="button"
              onClick={() => setAdding({ at: nextHalfHour(new Date()), hasTime: true })}
            >
              <PlusLabel>New</PlusLabel>
            </Button>
          )}
          {!mine && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setScope('person');
                setViewing(me);
              }}
            >
              Me
            </Button>
          )}
          <Select
            aria-label="Show"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value as Scope);
              setNodeId(null);
            }}
          >
            {SCOPES.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </Select>
          {group && (
            <Select
              aria-label={`Choose a ${scope}`}
              value={nodeId ?? ''}
              onChange={(e) => setNodeId(e.target.value || null)}
            >
              <option value="">Choose a {scope}…</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.label}
                </option>
              ))}
            </Select>
          )}
          {!group && people.isSuccess && (
            <PersonPicker
              label="Show calendar for"
              people={[me, ...people.data.filter((p) => p.id !== user.id)]}
              value={viewing}
              onPick={setViewing}
              placeholder="Show calendar for…"
            />
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={() => setAnchor(startOfDay(new Date()))}>
          Today
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Previous"
          onClick={() => move(-1)}
        >
          <ChevronLeft />
        </Button>
        <Button type="button" variant="ghost" size="icon" aria-label="Next" onClick={() => move(1)}>
          <ChevronRight />
        </Button>
        <h2 className="text-lg font-medium">{heading}</h2>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={weekends}
              onChange={(e) => {
                setWeekends(e.target.checked);
                remember(WEEKENDS_KEY, e.target.checked ? 'on' : 'off');
              }}
            />
            Show weekends
          </label>
          <div
            className="flex gap-1 rounded-md border p-0.5"
            role="tablist"
            aria-label="Calendar view"
          >
            {VIEWS.map((v) => (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={view === v.id}
                onClick={() => choose(v.id)}
                className={cn(
                  'rounded px-2 py-1 text-sm',
                  view === v.id
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {v.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div
        className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
        aria-label="Key"
      >
        <span className="flex items-center gap-1">
          <span className="size-3 rounded bg-teal-600" /> Tickets (due or booked)
        </span>
        <span className="flex items-center gap-1">
          <span className="size-3 rounded bg-sky-200 dark:bg-sky-900" /> Tasks
        </span>
        <span className="flex items-center gap-1">
          <span className="size-3 rounded bg-orange-200 dark:bg-orange-900" /> Site visits
        </span>
        <span className="flex items-center gap-1">
          <span className="size-3 rounded bg-lime-200 dark:bg-lime-900/60" /> Public holidays
        </span>
      </div>
      {group && !node && (
        <p className="text-sm text-muted-foreground">
          Choose a {scope} to see everyone’s tickets and tasks together.
        </p>
      )}
      {mine && (
        <p className="text-xs text-muted-foreground">
          Drag a task or a booked ticket time to move it, or click an empty time to add something.
        </p>
      )}
      {calendar.error && (
        <p role="alert" className="text-sm text-destructive">
          The calendar could not be loaded.
        </p>
      )}
      <ShowOwnerContext.Provider value={group}>
        {view === 'week' ? (
          <WeekView
            days={days}
            entries={calendar.entries}
            now={now}
            onOpenTask={setOpenEntry}
            drag={mine ? drag : undefined}
            onDropAt={dropped}
            onHover={hovered}
            preview={preview}
            onCreateAt={
              mine
                ? (day, minutes) => {
                    const at = new Date(day);
                    at.setMinutes(minutes);
                    setAdding({ at, hasTime: true });
                  }
                : undefined
            }
          />
        ) : (
          <MonthView
            year={anchor.getFullYear()}
            month={anchor.getMonth()}
            entries={calendar.entries}
            now={now}
            weekends={weekends}
            onOpenTask={setOpenEntry}
            onOpenDay={(d) => {
              setAnchor(d);
              choose('week');
            }}
            drag={mine ? drag : undefined}
            onDropAt={(day) => dropped(day, null)}
            onHover={(day) => hovered(day, null)}
            preview={preview}
            onCreateAt={mine ? (day) => setAdding({ at: day, hasTime: false }) : undefined}
          />
        )}
      </ShowOwnerContext.Provider>
      {pending && <RescheduleDialog move={pending} onClose={() => setPending(null)} />}
      {adding && (
        <QuickAdd at={adding.at} hasTime={adding.hasTime} onClose={() => setAdding(null)} />
      )}
      {openEntry &&
        (ownTask ? (
          <TaskDialog task={ownTask} onClose={() => setOpenEntry(null)} />
        ) : myTasks.isPending && mine ? null : (
          <TaskPeek entry={openEntry} onClose={() => setOpenEntry(null)} />
        ))}
    </div>
  );
}
