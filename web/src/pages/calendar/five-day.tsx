import { useEffect, useRef } from 'react';
import { useHolidays } from '@/lib/use-holidays';
import { cn } from '@/lib/utils';
import { EntryButton, EntryLabel, type DragApi } from './entry-link';
import type { DropPreview } from './shared';
import {
  addDays,
  allDayOn,
  clock,
  HOLIDAY_STYLE,
  isoDay,
  startOfDay,
  timedOn,
  type Entry,
} from './shared';

const HOUR = 48; // pixels per hour
const dayNumber = new Intl.DateTimeFormat('en-ZA', { day: 'numeric' });
const dayName = new Intl.DateTimeFormat('en-ZA', { weekday: 'long' });
const dayShort = new Intl.DateTimeFormat('en-ZA', { weekday: 'short' });
const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** Places overlapping entries side by side: each gets a lane and the number of lanes. */
export function layOut(entries: readonly Entry[]): { entry: Entry; lane: number; lanes: number }[] {
  const sorted = [...entries].sort((a, b) => a.start.getTime() - b.start.getTime());
  const placed: { entry: Entry; lane: number; lanes: number }[] = [];
  let group: typeof placed = [];
  let groupEnd = 0;
  const close = () => {
    const lanes = Math.max(1, ...group.map((p) => p.lane + 1));
    for (const p of group) p.lanes = lanes;
    group = [];
  };
  for (const entry of sorted) {
    if (group.length && entry.start.getTime() >= groupEnd) close();
    const busy = new Set(group.filter((p) => p.entry.end > entry.start).map((p) => p.lane));
    let lane = 0;
    while (busy.has(lane)) lane++;
    const placedEntry = { entry, lane, lanes: 1 };
    group.push(placedEntry);
    placed.push(placedEntry);
    groupEnd = Math.max(groupEnd, entry.end.getTime());
  }
  close();
  return placed;
}

/**
 * The days of one week as a time grid (Monday to Friday, or to Sunday when weekends are on).
 * Entries with only a day sit in a row at the top of each day; the rest sit at their time. It
 * opens scrolled to the time now when the week holds today, otherwise to the start of the
 * working day.
 */
export function WeekView({
  days,
  entries,
  now,
  onOpenTask,
  drag,
  onDropAt,
  onCreateAt,
  onHover,
  preview,
}: {
  days: Date[];
  entries: readonly Entry[];
  now: Date;
  onOpenTask: (entry: Entry) => void;
  /** Present on your own calendar: entries can be picked up, and dropped on a day or time. */
  drag?: DragApi;
  /** Something was dropped on a day; pointerMinutes is where in the day, or null for the all-day row. */
  onDropAt?: (day: Date, pointerMinutes: number | null) => void;
  /** An empty stretch of a day was clicked (minutes from midnight, rounded down to the half hour). */
  onCreateAt?: (day: Date, minutes: number) => void;
  /** Something is being dragged over a day (pointerMinutes null over the all-day row). */
  onHover?: (day: Date, pointerMinutes: number | null) => void;
  /** Where a drop would land: a day, and when the day is a time grid, the minutes it covers. */
  preview?: DropPreview | null;
}) {
  const today = startOfDay(now);
  const scroller = useRef<HTMLDivElement>(null);
  const nowTop = ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR;
  const first = isoDay(days[0]!);
  const showsToday = days.some((d) => isoDay(d) === isoDay(today));

  // Open at the first thing of the week (an hour above it), or, if the week is empty, at the
  // time now (this week) or 07:00. Runs again only when a different week or first entry loads.
  const earliest = entries
    .filter((e) => e.day === null)
    .reduce<number | null>((min, e) => {
      const minutes = Math.max(0, (e.start.getTime() - startOfDay(e.start).getTime()) / 60_000);
      return min === null || minutes < min ? minutes : min;
    }, null);
  useEffect(() => {
    const el = scroller.current;
    const target =
      earliest !== null ? (earliest / 60) * HOUR - HOUR : showsToday ? nowTop - 2 * HOUR : 6 * HOUR;
    if (el) el.scrollTop = Math.max(0, target);
    // Not on every minute tick: after it opens, the person scrolls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first, earliest]);

  const holidayOn = useHolidays(days.map(isoDay));
  const allDay = days.map((d) => allDayOn(entries, d));
  const hasAllDay = allDay.some((a) => a.length > 0);

  return (
    <div className="grid gap-0 overflow-hidden rounded-lg border" aria-label="Week calendar">
      <div ref={scroller} className="relative h-[34rem] overflow-y-auto" data-testid="week-grid">
        <div className="sticky top-0 z-20 border-b bg-background">
          <div
            className="grid"
            style={{ gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))` }}
          >
            <div />
            {days.map((d) => {
              const iso = isoDay(d);
              const isToday = iso === isoDay(today);
              const holiday = holidayOn(iso);
              return (
                <div
                  key={iso}
                  className={cn(
                    'grid justify-items-center gap-0.5 border-l px-1 py-2',
                    isToday && 'bg-teal-500/10',
                  )}
                >
                  <span
                    aria-current={isToday ? 'date' : undefined}
                    className={cn(
                      'flex size-7 items-center justify-center rounded-full text-sm',
                      isToday ? 'bg-teal-600 font-semibold text-white' : 'border',
                    )}
                  >
                    {dayNumber.format(d)}
                  </span>
                  <span
                    className={cn('text-xs', isToday ? 'font-semibold' : 'text-muted-foreground')}
                  >
                    <span className="hidden lg:inline">{dayName.format(d)}</span>
                    <span className="lg:hidden">{dayShort.format(d)}</span>
                  </span>
                  {holiday && (
                    <span
                      className={cn(
                        'w-full truncate rounded px-1 text-center text-[11px]',
                        HOLIDAY_STYLE,
                      )}
                      title={holiday}
                    >
                      {holiday}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {hasAllDay && (
            <div
              className="grid border-t"
              style={{ gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))` }}
              aria-label="All-day"
            >
              <span className="px-1 py-1 text-right text-[11px] text-muted-foreground">
                All day
              </span>
              {allDay.map((list, i) => (
                <div
                  key={isoDay(days[i]!)}
                  className="grid content-start gap-0.5 border-l p-0.5"
                  data-day={isoDay(days[i]!)}
                  onDragOver={(e) => {
                    if (!drag) return;
                    e.preventDefault();
                    onHover?.(days[i]!, null);
                  }}
                  onDrop={(e) => {
                    if (!drag) return;
                    e.preventDefault();
                    onDropAt?.(days[i]!, null);
                  }}
                >
                  {list.map((e) => (
                    <EntryButton
                      key={e.item.key}
                      entry={e}
                      onOpenTask={onOpenTask}
                      drag={drag}
                      className="flex items-center truncate py-1 text-[11px]"
                    >
                      <EntryLabel entry={e} />
                    </EntryButton>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
        <div
          className="relative grid"
          style={{
            height: HOUR * 24,
            gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))`,
          }}
        >
          <div className="relative">
            {Array.from({ length: 24 }, (_, h) => (
              <span
                key={h}
                className="absolute right-2 -translate-y-1/2 text-[11px] text-muted-foreground"
                style={{ top: h * HOUR }}
              >
                {h ? hourLabel(h) : ''}
              </span>
            ))}
          </div>
          {days.map((d) => {
            const iso = isoDay(d);
            const isToday = iso === isoDay(today);
            const dayStart = startOfDay(d).getTime();
            return (
              <div
                key={iso}
                className={cn('relative border-l', isToday && 'bg-teal-500/10')}
                data-day={iso}
                onDragOver={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  const box = e.currentTarget.getBoundingClientRect();
                  onHover?.(d, ((e.clientY - box.top) / HOUR) * 60);
                }}
                onDrop={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  const box = e.currentTarget.getBoundingClientRect();
                  onDropAt?.(d, ((e.clientY - box.top) / HOUR) * 60);
                }}
                onClick={(e) => {
                  if (!onCreateAt || !(e.target as HTMLElement).dataset.slot) return;
                  const box = e.currentTarget.getBoundingClientRect();
                  const minutes = Math.floor(((e.clientY - box.top) / HOUR) * 2) * 30;
                  onCreateAt(d, Math.min(minutes, 23 * 60 + 30));
                }}
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <div
                    key={h}
                    data-slot=""
                    className={cn('border-t border-border/60', onCreateAt && 'cursor-cell')}
                    style={{ height: HOUR }}
                  />
                ))}
                {layOut(timedOn(entries, d)).map(({ entry, lane, lanes }) => {
                  // An entry that runs past midnight is cut to this day.
                  const from = Math.max(entry.start.getTime(), dayStart);
                  const to = Math.min(
                    entry.end.getTime(),
                    addDays(new Date(dayStart), 1).getTime(),
                  );
                  // The same 2px of space everywhere: from an hour line (which is 1px thick), from
                  // the next entry above or below, and from the sides.
                  const onHour = (t: number) => (t - dayStart) % 3_600_000 === 0;
                  const topGap = onHour(from) ? 3 : 1;
                  const bottomGap = onHour(to) ? 2 : 1;
                  const top = ((from - dayStart) / 3_600_000) * HOUR + topGap;
                  const height = Math.max(
                    20,
                    ((to - from) / 3_600_000) * HOUR - topGap - bottomGap,
                  );
                  const GAP = 2;
                  const width = `(100% - ${(lanes - 1) * GAP + 2 * GAP}px) / ${lanes}`;
                  return (
                    <EntryButton
                      key={entry.item.key}
                      entry={entry}
                      onOpenTask={onOpenTask}
                      drag={drag}
                      pixelsPerMinute={HOUR / 60}
                      className={cn(
                        'absolute overflow-hidden py-0.5 text-[11px] leading-tight shadow-sm',
                        // A short block centres its line in the block.
                        height < 36 && 'flex items-center',
                      )}
                      style={{
                        top,
                        height,
                        left: `calc(${GAP}px + (${width}) * ${lane} + ${lane * GAP}px)`,
                        width: `calc(${width})`,
                      }}
                    >
                      <span
                        className={cn(
                          'min-w-0',
                          height < 36 ? 'flex w-full items-center gap-1' : 'grid',
                        )}
                      >
                        <EntryLabel entry={entry} className="font-medium" />
                        <span className={cn('opacity-80', 'shrink-0')}>
                          {entry.item.end
                            ? `${clock.format(entry.start)} to ${clock.format(entry.end)}`
                            : clock.format(entry.start)}
                        </span>
                      </span>
                    </EntryButton>
                  );
                })}
                {preview?.iso === iso && (
                  <div
                    aria-hidden
                    data-testid="drop-preview"
                    className={cn(
                      'pointer-events-none absolute z-10 rounded border-2 border-dashed border-teal-600 bg-teal-500/20',
                      preview.startMinutes === null ? 'inset-0' : 'inset-x-0.5',
                    )}
                    style={
                      preview.startMinutes === null
                        ? undefined
                        : {
                            top: (preview.startMinutes / 60) * HOUR,
                            height: Math.max(20, (preview.length / 60) * HOUR),
                          }
                    }
                  />
                )}
                {isToday && (
                  <div
                    className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
                    style={{ top: nowTop }}
                    aria-label="Now"
                  >
                    <span className="-ml-1 size-2 rounded-full bg-red-500" />
                    <span className="h-0.5 flex-1 bg-red-500" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
