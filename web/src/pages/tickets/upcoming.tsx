import type { TicketPage, TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import type { ChangeEvent } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import {
  EMPTY_SCHEDULE,
  scheduleIsBlank,
  scheduleTimes,
  updateSchedule,
  type ScheduleValue,
} from '@/lib/schedule';
import { cn } from '@/lib/utils';
import { MonthCalendar } from './month-calendar';
import { referenceLabel } from '@/lib/reference';
import { TicketSubject } from './done';
import { TasksSection } from './tasks';
import { REMINDERS } from './plan';

const clock = new Intl.DateTimeFormat('en-ZA', { hour: '2-digit', minute: '2-digit' });
const dayName = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

/** "Mon 14 Dec, 09:00 to 11:00", with the end day too when it runs past midnight. */
export function formatBooking(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  const sameDay = s.toDateString() === e.toDateString();
  return `${dayName.format(s)}, ${clock.format(s)} to ${sameDay ? '' : `${dayName.format(e)}, `}${clock.format(e)}`;
}

/**
 * What goes with a booked slot: whether it is a visit on site (it then shows on the calendar
 * as a site visit, with the ticket's site) and when to be reminded (15 minutes before by
 * default, or not at all), the same box as for a subtask.
 */
export function BookingExtras({
  siteName,
  noSite = 'choose a site on the ticket first',
  onSite,
  onOnSite,
  remind,
  onRemind,
}: {
  /** The ticket's site, or null when it has none (the tick then waits for one). */
  siteName: string | null;
  /** Why the tick is waiting, when there is no site. */
  noSite?: string;
  onSite: boolean;
  onOnSite: (value: boolean) => void;
  remind: number | null;
  onRemind: (value: number | null) => void;
}) {
  return (
    <div className="grid gap-2">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={onSite && siteName !== null}
          disabled={siteName === null}
          onChange={(e) => onOnSite(e.target.checked)}
        />
        {siteName === null ? (
          <span className="text-muted-foreground">On-site visit ({noSite})</span>
        ) : (
          <span>On-site visit at {siteName}</span>
        )}
      </label>
      <div className="grid gap-1">
        <Label htmlFor="schedule-remind" className="text-xs text-muted-foreground">
          Reminder
        </Label>
        <Select
          id="schedule-remind"
          value={remind === null ? '' : String(remind)}
          onChange={(e) => onRemind(e.target.value === '' ? null : Number(e.target.value))}
        >
          {REMINDERS.map((r) => (
            <option key={r.label} value={r.minutes === null ? '' : String(r.minutes)}>
              {r.label}
            </option>
          ))}
          {!REMINDERS.some((r) => r.minutes === remind) && (
            <option value={String(remind)}>{remind} minutes before</option>
          )}
        </Select>
      </div>
    </div>
  );
}

/** Day, start, duration and end for scheduling a ticket; any two of the last three fill in the third. */
export function ScheduleFields({
  value,
  onChange,
}: {
  value: ScheduleValue;
  onChange: (value: ScheduleValue) => void;
}) {
  const times = scheduleTimes(value);
  const set = (field: keyof ScheduleValue) => (e: ChangeEvent<HTMLInputElement>) =>
    onChange(updateSchedule(value, field, e.target.value));
  return (
    <fieldset className="grid gap-1">
      <legend className="text-sm font-medium">Schedule (optional)</legend>
      <div className="grid grid-cols-3 gap-2">
        <div className="col-span-3 grid gap-1">
          <Label htmlFor="schedule-date" className="text-xs text-muted-foreground">
            Scheduled day
          </Label>
          <Input id="schedule-date" type="date" value={value.date} onChange={set('date')} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="schedule-start" className="text-xs text-muted-foreground">
            Start
          </Label>
          <Input id="schedule-start" type="time" value={value.start} onChange={set('start')} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="schedule-duration" className="text-xs text-muted-foreground">
            Duration
          </Label>
          <Input
            id="schedule-duration"
            inputMode="numeric"
            placeholder="1:30"
            value={value.duration}
            onChange={set('duration')}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="schedule-end" className="text-xs text-muted-foreground">
            End
          </Label>
          <Input id="schedule-end" type="time" value={value.end} onChange={set('end')} />
        </div>
      </div>
      {times && times.start.toDateString() !== times.end.toDateString() && (
        <p className="text-xs text-muted-foreground">Runs into the next day.</p>
      )}
      {!scheduleIsBlank(value) && (
        <button
          type="button"
          className="justify-self-start text-xs text-muted-foreground underline hover:text-foreground"
          onClick={() => onChange(EMPTY_SCHEDULE)}
        >
          Clear the schedule
        </button>
      )}
    </fieldset>
  );
}

function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** "Today", "Tomorrow" or the day's name, for grouping the list. */
function dayHeading(date: Date, today: Date): string {
  const days = Math.round((startOfDay(date).getTime() - today.getTime()) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days < 0) return 'Earlier';
  return dayName.format(date);
}

function startOfDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * The signed-in person's booked tickets for the coming week, by day, like the upcoming list
 * in a mail program's calendar. Coordinators book them when assigning.
 */
export function UpcomingPanel({
  days = 7,
  className,
  heading = true,
  label = 'Upcoming',
}: {
  days?: number;
  className?: string;
  /** Off inside the calendar, whose view picker already says Upcoming. */
  heading?: boolean;
  /** What screen readers call the panel (the Home widget already has the name Upcoming). */
  label?: string;
}) {
  const today = startOfToday();
  const until = new Date(today);
  until.setDate(until.getDate() + days);
  const params = new URLSearchParams({
    assignee: 'me',
    sort: 'scheduled',
    scheduledFrom: today.toISOString(),
    scheduledTo: until.toISOString(),
  });
  const upcoming = useQuery({
    queryKey: ['tickets', 'upcoming', today.toISOString(), days],
    queryFn: () => api<TicketPage>(`/tickets?${params.toString()}`),
  });
  const tickets = (upcoming.data?.tickets ?? []).filter((t) => t.scheduledStart && t.scheduledEnd);
  const groups: { heading: string; tickets: TicketView[] }[] = [];
  for (const t of tickets) {
    const heading = dayHeading(new Date(t.scheduledStart!), today);
    const last = groups.at(-1);
    if (last?.heading === heading) last.tickets.push(t);
    else groups.push({ heading, tickets: [t] });
  }

  return (
    <section
      aria-label={label}
      className={cn('grid content-start gap-2 rounded-lg border p-2', className)}
    >
      {heading && (
        <h2 className="flex items-center gap-2 font-semibold">
          <CalendarClock className="size-4" /> Upcoming
        </h2>
      )}
      <MonthCalendar />
      {upcoming.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing scheduled for the next {days} days.</p>
      ) : (
        groups.map((g) => (
          <div key={g.heading} className="grid gap-1">
            <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              {g.heading}
            </h3>
            <ul className="grid gap-1">
              {g.tickets.map((t) => (
                <li key={t.id}>
                  <a
                    href={`/tickets/${t.reference}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/tickets/${t.reference}`);
                    }}
                    className="grid gap-0.5 rounded-md border-l-2 border-primary/60 px-2 py-1 text-sm hover:bg-accent/50"
                  >
                    <span className="text-xs text-muted-foreground">
                      {clock.format(new Date(t.scheduledStart!))} to{' '}
                      {clock.format(new Date(t.scheduledEnd!))} · {referenceLabel(t.reference)}
                    </span>
                    <TicketSubject ticket={t} />
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      <TasksSection />
    </section>
  );
}
