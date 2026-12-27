import { useHolidays } from '@/lib/use-holidays';
import { cn } from '@/lib/utils';
import { monthWeeks } from '@/pages/tickets/month-calendar';
import { EntryButton, EntryLabel, type DragApi } from './entry-link';
import {
  type DropPreview,
  clock,
  entriesOn,
  HOLIDAY_STYLE,
  isoDay,
  startOfDay,
  type Entry,
} from './shared';

const shortMonth = new Intl.DateTimeFormat('en-ZA', { day: 'numeric', month: 'short' });
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** How many entries fit in a day before "+N more". */
export const SHOWN = 3;

/** The weeks a month view covers, Monday first. */
export const monthRange = (year: number, month: number) => monthWeeks(year, month);

/**
 * A month like a wall calendar. Each day shows up to three entries, all-day ones first, and
 * "+N more" for the rest, which opens that week so the day can be read in full. Weekends can
 * be left out.
 */
export function MonthView({
  year,
  month,
  entries,
  now,
  weekends,
  onOpenTask,
  onOpenDay,
  drag,
  onDropAt,
  onCreateAt,
  onHover,
  preview,
}: {
  year: number;
  month: number;
  entries: readonly Entry[];
  now: Date;
  weekends: boolean;
  onOpenTask: (entry: Entry) => void;
  onOpenDay: (day: Date) => void;
  /** Present on your own calendar: entries can be picked up and dropped on another day. */
  drag?: DragApi;
  onDropAt?: (day: Date) => void;
  /** An empty part of a day was clicked. */
  onCreateAt?: (day: Date) => void;
  onHover?: (day: Date) => void;
  preview?: DropPreview | null;
}) {
  const weeks = monthRange(year, month);
  const holidayOn = useHolidays(weeks.flat().map(isoDay));
  const columns = weekends ? 7 : 5;
  const todayIso = isoDay(now);

  return (
    <div className="grid gap-2" aria-label="Month calendar">
      <div
        className="grid overflow-hidden rounded-lg border"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {WEEKDAYS.slice(0, columns).map((d) => (
          <div
            key={d}
            className="border-b py-1 text-center text-xs font-medium text-muted-foreground uppercase"
          >
            {d}
          </div>
        ))}
        {weeks
          .flatMap((week) => week.slice(0, columns))
          .map((d, i) => {
            const iso = isoDay(d);
            const holiday = holidayOn(iso);
            const isToday = iso === todayIso;
            const inMonth = d.getMonth() === month;
            const list = entriesOn(entries, d);
            const slots = SHOWN;
            return (
              <div
                key={iso}
                className={cn(
                  'grid min-h-28 content-start gap-0.5 border-t p-1',
                  i % columns !== 0 && 'border-l',
                  d.getDay() === 0 || d.getDay() === 6 ? 'bg-muted/40' : '',
                  !inMonth && 'opacity-60',
                  isToday && 'bg-teal-500/10',
                  preview?.iso === iso && 'bg-teal-500/20 ring-2 ring-teal-600 ring-inset',
                )}
                data-day={iso}
                onDragOver={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  onHover?.(d);
                }}
                onDrop={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  onDropAt?.(d);
                }}
                onClick={(e) => {
                  if (
                    onCreateAt &&
                    (e.target === e.currentTarget ||
                      (e.target as HTMLElement).dataset.blank !== undefined)
                  )
                    onCreateAt(d);
                }}
              >
                <span
                  data-blank=""
                  aria-current={isToday ? 'date' : undefined}
                  className={cn(
                    'mx-auto flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-xs',
                    !inMonth && 'text-muted-foreground',
                    isToday && 'bg-teal-600 font-semibold text-white',
                  )}
                >
                  {d.getDate() === 1 ? shortMonth.format(d) : d.getDate()}
                </span>
                {holiday && (
                  <span
                    className={cn('truncate rounded px-1 text-[11px]', HOLIDAY_STYLE)}
                    title={holiday}
                  >
                    {holiday}
                  </span>
                )}
                {list.slice(0, slots).map((e) => (
                  <EntryButton
                    key={e.item.key}
                    entry={e}
                    onOpenTask={onOpenTask}
                    drag={drag}
                    className="flex min-w-0 items-center gap-1 text-[11px]"
                  >
                    {!e.day && (
                      <span className="shrink-0">
                        {e.start < startOfDay(d) ? '↳' : clock.format(e.start)}
                      </span>
                    )}
                    <EntryLabel entry={e} />
                  </EntryButton>
                ))}
                {list.length > slots && (
                  <button
                    type="button"
                    className="px-1 text-left text-[11px] text-muted-foreground hover:underline"
                    onClick={() => onOpenDay(d)}
                  >
                    +{list.length - slots} more
                  </button>
                )}
              </div>
            );
          })}
      </div>
    </div>
  );
}
