import { ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const SLOTS = Array.from({ length: 48 }, (_, i) => {
  const h = String(Math.floor(i / 2)).padStart(2, '0');
  return `${h}:${i % 2 ? '30' : '00'}`;
});
const pad = (n: number) => String(n).padStart(2, '0');
const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();
const monthFormat = new Intl.DateTimeFormat('en-ZA', { month: 'long', year: 'numeric' });

/** A time to start with for a day: 09:00 on a later day, the next half-hour mark today. */
export function defaultTime(day: Date, now = new Date()): string {
  if (!sameDay(day, now)) return '09:00';
  // The next half-hour mark after now (14:17 gives 14:30, 14:30 gives 15:00).
  const h = now.getHours();
  if (now.getMinutes() < 30) return `${pad(h)}:30`;
  return h === 23 ? '23:59' : `${pad(h + 1)}:00`;
}

/** Joins a day and an "HH:MM" time (browser time zone). */
export function atTime(day: Date, time: string): Date {
  const [h, m] = time.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
}

/**
 * The scheduling popup (like Google Tasks): a month calendar and a "Set time" box with a list
 * of half-hour times, which can also be typed as HH:MM. Done hands back the chosen date and time.
 */
export function SchedulePopup({
  value,
  onDone,
  onCancel,
  anchor,
  optionalTime = false,
  valueHasTime = true,
}: {
  value: Date | null;
  onDone: (when: Date, hasTime: boolean) => void;
  onCancel: () => void;
  /** For a due date: the time can be left empty, meaning any time that day. */
  optionalTime?: boolean;
  /** With optionalTime: whether the value already carries a time (else the box starts empty). */
  valueHasTime?: boolean;
  /** The element the popup opens beside. It floats over the page, so a small box can't clip it. */
  anchor: HTMLElement | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!anchor || !box.current) return;
    const rect = anchor.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = box.current;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - w - 8));
    let top = rect.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
    setPos({ top, left });
  }, [anchor]);
  const today = new Date();
  const [day, setDay] = useState<Date | null>(value);
  const [cursor, setCursor] = useState(
    new Date((value ?? today).getFullYear(), (value ?? today).getMonth(), 1),
  );
  const [time, setTime] = useState(
    value && !(optionalTime && !valueHasTime)
      ? `${pad(value.getHours())}:${pad(value.getMinutes())}`
      : '',
  );
  const [listOpen, setListOpen] = useState(false);

  // Monday-first grid of whole weeks covering the month.
  const offset = (cursor.getDay() + 6) % 7;
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1 - offset);
  const weeks = Math.ceil(
    (offset + new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate()) / 7,
  );
  const days = Array.from(
    { length: weeks * 7 },
    (_, i) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + i),
  );
  // A time that is already one of the slots shows the whole list, so it can be changed.
  const shown = SLOTS.includes(time) ? SLOTS : SLOTS.filter((s) => s.startsWith(time.trim()));
  const timeOk = time === '' || TIME.test(time);
  const done = () => {
    if (!day || !timeOk) return;
    if (optionalTime && time === '') onDone(atTime(day, '00:00'), false);
    else onDone(atTime(day, time || defaultTime(day)), true);
  };

  return createPortal(
    <div
      role="dialog"
      aria-label="Set date and time"
      ref={box}
      style={pos ?? { visibility: 'hidden' }}
      className="fixed z-[60] w-72 rounded-xl border bg-card p-2.5 text-card-foreground shadow-lg"
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="font-medium">{monthFormat.format(cursor)}</span>
        <span className="flex gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Previous month"
            onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}
          >
            <ChevronLeft />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Next month"
            onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}
          >
            <ChevronRight />
          </Button>
        </span>
      </div>
      <div className="grid grid-cols-7 text-center text-xs">
        {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
          <span key={i} className="py-1 font-medium text-muted-foreground">
            {d}
          </span>
        ))}
        {days.map((d) => {
          const inMonth = d.getMonth() === cursor.getMonth();
          const selected = day !== null && sameDay(d, day);
          return (
            <button
              key={d.getTime()}
              type="button"
              aria-label={d.toDateString()}
              aria-pressed={selected}
              onClick={() => setDay(d)}
              className={cn(
                'mx-auto flex size-9 items-center justify-center rounded-full text-sm hover:bg-accent',
                !inMonth && 'text-muted-foreground/50',
                sameDay(d, today) && 'ring-1 ring-primary',
                selected && 'bg-primary text-primary-foreground hover:bg-primary',
              )}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
      <div className="relative mt-3 flex items-center gap-2">
        <Clock className="size-4 shrink-0 text-muted-foreground" />
        <Input
          aria-label="Set time"
          placeholder={optionalTime ? 'Set time (optional)' : 'Set time'}
          autoComplete="off"
          value={time}
          aria-invalid={!timeOk}
          onChange={(e) => {
            setTime(e.target.value);
            setListOpen(true);
          }}
          onFocus={() => {
            // Start on the next half-hour mark, so a tap on Done is usually enough.
            if (!time && !optionalTime) setTime(defaultTime(day ?? today, new Date()));
            setListOpen(true);
          }}
          onBlur={() => setListOpen(false)}
        />
        {listOpen && shown.length > 0 && (
          <ul
            role="listbox"
            className="field-surface absolute bottom-full left-6 right-0 z-10 mb-1 max-h-44 overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
          >
            {shown.map((s) => (
              <li
                key={s}
                role="option"
                aria-selected={s === time}
                ref={(el) => {
                  if (s === time) el?.scrollIntoView?.({ block: 'center' });
                }}
                // mousedown, so it happens before the box loses focus and closes.
                onMouseDown={(e) => {
                  e.preventDefault();
                  setTime(s);
                  setListOpen(false);
                }}
                className={cn(
                  'cursor-pointer rounded px-2 py-1.5 hover:bg-accent',
                  s === time && 'font-semibold',
                )}
              >
                {s}
              </li>
            ))}
          </ul>
        )}
      </div>
      {!timeOk && <p className="mt-1 text-xs text-destructive">Use a time like 14:30.</p>}
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" disabled={!day || !timeOk} onClick={done}>
          Done
        </Button>
      </div>
    </div>,
    document.body,
  );
}
