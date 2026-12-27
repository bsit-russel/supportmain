import type { TicketPage } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { HOLIDAY_STYLE } from '@/pages/calendar/shared';
import { useHolidays } from '@/lib/use-holidays';
import { cn } from '@/lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthName = new Intl.DateTimeFormat('en-ZA', { month: 'long', year: 'numeric' });
const fullDay = new Intl.DateTimeFormat('en-ZA', { dateStyle: 'full' });
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

/** The weeks shown for a month, Monday first, padded with days from either side. */
export function monthWeeks(year: number, month: number): Date[][] {
  const first = new Date(year, month, 1);
  const start = new Date(first);
  start.setDate(1 - ((first.getDay() + 6) % 7)); // back to Monday
  const weeks: Date[][] = [];
  const day = new Date(start);
  do {
    const week: Date[] = [];
    for (let i = 0; i < 7; i++) {
      week.push(new Date(day));
      day.setDate(day.getDate() + 1);
    }
    weeks.push(week);
  } while (day.getMonth() === month);
  return weeks;
}

/**
 * A month at a glance: today and this week stand out, weekends have a grey circle, South
 * African public holidays a deep teal one, and a dot marks days with something scheduled.
 */
export function MonthCalendar() {
  const today = new Date();
  const [shown, setShown] = useState({ year: today.getFullYear(), month: today.getMonth() });
  const weeks = monthWeeks(shown.year, shown.month);
  const holidayOn = useHolidays(weeks.flat().map(isoDay));
  const from = weeks[0]![0]!;
  const to = new Date(weeks.at(-1)![6]!);
  to.setDate(to.getDate() + 1);

  const booked = useQuery({
    queryKey: ['tickets', 'month', isoDay(from)],
    queryFn: () =>
      api<TicketPage>(
        `/tickets?${new URLSearchParams({
          assignee: 'me',
          sort: 'scheduled',
          scheduledFrom: from.toISOString(),
          scheduledTo: to.toISOString(),
        }).toString()}`,
      ),
  });
  const bookedDays = new Set<string>();
  for (const t of booked.data?.tickets ?? []) {
    if (!t.scheduledStart || !t.scheduledEnd) continue;
    const d = new Date(t.scheduledStart);
    const end = new Date(t.scheduledEnd);
    while (d < end) {
      bookedDays.add(isoDay(d));
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
    }
  }

  const move = (by: number) => {
    const d = new Date(shown.year, shown.month + by, 1);
    setShown({ year: d.getFullYear(), month: d.getMonth() });
  };
  const todayIso = isoDay(today);

  return (
    <div className="grid gap-2" aria-label="Month calendar">
      <div className="flex items-center justify-between">
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label="Previous month"
          onClick={() => move(-1)}
        >
          <ChevronLeft />
        </Button>
        <button
          type="button"
          className="text-sm font-medium hover:underline"
          title="Back to this month"
          onClick={() => setShown({ year: today.getFullYear(), month: today.getMonth() })}
        >
          {monthName.format(new Date(shown.year, shown.month, 1))}
        </button>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label="Next month"
          onClick={() => move(1)}
        >
          <ChevronRight />
        </Button>
      </div>
      <table className="w-full table-fixed border-separate border-spacing-y-0.5 text-center text-xs">
        <thead>
          <tr>
            {WEEKDAYS.map((d) => (
              <th key={d} scope="col" className="font-normal text-muted-foreground">
                {d}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => {
            const thisWeek = week.some((d) => isoDay(d) === todayIso);
            return (
              <tr key={isoDay(week[0]!)} className={cn(thisWeek && 'bg-accent/60')}>
                {week.map((d, i) => {
                  const iso = isoDay(d);
                  const holiday = holidayOn(iso);
                  const weekend = i >= 5;
                  const inMonth = d.getMonth() === shown.month;
                  const isToday = iso === todayIso;
                  const labels = [
                    fullDay.format(d),
                    holiday,
                    isToday && 'today',
                    bookedDays.has(iso) && 'something scheduled',
                  ].filter(Boolean);
                  return (
                    <td
                      key={iso}
                      className={cn(
                        'py-0.5',
                        thisWeek && i === 0 && 'rounded-l-md',
                        thisWeek && i === 6 && 'rounded-r-md',
                      )}
                    >
                      <span
                        title={labels.join(', ')}
                        aria-label={labels.join(', ')}
                        aria-current={isToday ? 'date' : undefined}
                        data-holiday={holiday ? 'true' : undefined}
                        className={cn(
                          'relative mx-auto flex size-7 items-center justify-center rounded-full',
                          !inMonth && 'opacity-40',
                          weekend && !holiday && 'bg-muted',
                          holiday && HOLIDAY_STYLE,
                          isToday && 'font-bold ring-2 ring-primary',
                        )}
                      >
                        {d.getDate()}
                        {bookedDays.has(iso) && (
                          <span className="absolute bottom-0.5 size-1 rounded-full bg-current" />
                        )}
                      </span>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
