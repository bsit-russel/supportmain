import type { TimeCheckResult, TimeDefaults, TimeEntryRequest } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TimeField } from '@/components/time-field';
import { ActiveTimer, Heartbeat, LONG_GAP_MS } from '@/lib/active-timer';
import {
  clockMinutes,
  updateSchedule,
  formatDuration,
  formatClock,
  type ScheduleValue,
} from '@/lib/schedule';
import { entryTimes, formatMinutes, today } from '@/lib/time';
import { cn } from '@/lib/utils';

const clock = new Intl.DateTimeFormat('en-ZA', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const dayFormat = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

const ACTIVITY = [
  'pointermove',
  'pointerdown',
  'keydown',
  'wheel',
  'scroll',
  'touchstart',
] as const;
const storageKey = (ticketId: string) => `sm-active-time-${ticketId}`;
const openedKey = (ticketId: string) => `sm-opened-${ticketId}`;
const beatKey = (ticketId: string) => `sm-beat-${ticketId}`;

/** Whether the page was last alive too long ago for the saved time to still mean anything. */
function longAgo(ticketId: string): boolean {
  try {
    const beat = Number(sessionStorage.getItem(beatKey(ticketId))) || 0;
    return beat > 0 && Date.now() - beat >= LONG_GAP_MS;
  } catch {
    return false;
  }
}

/** When this ticket was opened, kept over a reload (but not after the page was away long). */
function savedOpened(ticketId: string): number {
  const now = Date.now();
  try {
    const saved = Number(sessionStorage.getItem(openedKey(ticketId))) || 0;
    if (saved && saved <= now && now - saved < 24 * 60 * 60 * 1000 && !longAgo(ticketId)) {
      return saved;
    }
    sessionStorage.setItem(openedKey(ticketId), String(now));
  } catch {
    // Not kept.
  }
  return now;
}

function savedTime(ticketId: string): number {
  if (longAgo(ticketId)) return 0;
  try {
    return Number(sessionStorage.getItem(storageKey(ticketId))) || 0;
  } catch {
    // Private browsing: the time just isn't kept over a reload.
    return 0;
  }
}

/** What the timer has counted so far, in active minutes, counting from the ticket being opened. */
export function useActiveTime(ticketId: string) {
  const [timer] = useState(() => new ActiveTimer(Date.now(), savedTime(ticketId)));
  // The clock as of the last redraw; it moves every few seconds while the page is open.
  const [now, setNow] = useState(() => Date.now());
  const [openedAt, setOpenedAt] = useState(() => savedOpened(ticketId));
  // How many times the page came back after a long gap and the strip started again.
  const [restarts, setRestarts] = useState(0);
  useEffect(() => {
    const heart = new Heartbeat(Date.now());
    /** A sign of life; after a long gap (computer off, asleep, locked) everything starts again. */
    const alive = () => {
      const at = Date.now();
      if (!heart.beat(at)) return;
      timer.reset(at);
      setOpenedAt(at);
      setNow(at);
      setRestarts((r) => r + 1);
      try {
        sessionStorage.removeItem(storageKey(ticketId));
        sessionStorage.setItem(openedKey(ticketId), String(at));
      } catch {
        // Not kept.
      }
    };
    const save = () => {
      try {
        sessionStorage.setItem(beatKey(ticketId), String(Date.now()));
        sessionStorage.setItem(storageKey(ticketId), String(timer.snapshot(Date.now())));
      } catch {
        // Not kept.
      }
    };
    const seen = () => {
      alive();
      timer.activity(Date.now());
    };
    const visibility = () => {
      alive();
      timer.visibility(document.visibilityState === 'visible', Date.now());
      save();
      setNow(Date.now());
    };
    for (const e of ACTIVITY) window.addEventListener(e, seen, { passive: true, capture: true });
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', save);
    const tick = window.setInterval(() => {
      alive();
      save();
      setNow(Date.now());
    }, 5000);
    visibility();
    return () => {
      for (const e of ACTIVITY) window.removeEventListener(e, seen, { capture: true });
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', save);
      window.clearInterval(tick);
      save();
    };
  }, [ticketId, timer]);
  return {
    milliseconds: timer.elapsed(now),
    running: timer.running(now),
    now,
    openedAt,
    restarts,
    reset: () => {
      timer.reset(Date.now());
      setOpenedAt(Date.now());
      try {
        sessionStorage.removeItem(storageKey(ticketId));
        sessionStorage.setItem(openedKey(ticketId), String(Date.now()));
      } catch {
        // Not kept.
      }
      setNow(Date.now());
    },
  };
}

/**
 * The time logged with a reply or note. It follows the
 * active timer until a field is changed by hand; the entry is checked before the message goes.
 */
export function useTimeLog(ticketId: string, reference: string) {
  // The next entry starts no earlier than where the person's last one ended, so time logged
  // on another ticket in the meantime never overlaps.
  const lastEnd = useQuery({
    queryKey: ['tickets', reference, 'time', 'last-end'],
    queryFn: () => api<{ endedAt: string | null }>(`/tickets/${reference}/time/last-end`),
  });
  const floorMs = lastEnd.data?.endedAt ? Date.parse(lastEnd.data.endedAt) : 0;
  const active = useActiveTime(ticketId);
  const [logging, setLogging] = useState(true);
  // What was typed belongs to the stretch it was typed in: if the page was away for a long time
  // and the strip started again, it is dropped and the fields follow the timer.
  const [typedIn, setTypedIn] = useState<{ value: ScheduleValue | null; restarts: number }>({
    value: null,
    restarts: 0,
  });
  const typed = typedIn.restarts === active.restarts ? typedIn.value : null;
  const setTyped = (
    update: ScheduleValue | null | ((v: ScheduleValue | null) => ScheduleValue | null),
  ) =>
    setTypedIn((current) => {
      const before = current.restarts === active.restarts ? current.value : null;
      return {
        value: typeof update === 'function' ? update(before) : update,
        restarts: active.restarts,
      };
    });
  // Whether new time starts as billable follows the customer's agreement until the person
  // ticks the box themselves.
  const defaults = useQuery({
    queryKey: ['tickets', reference, 'time', 'defaults'],
    queryFn: () => api<TimeDefaults>(`/tickets/${reference}/time/defaults`),
  });
  const [billableChoice, setBillable] = useState<boolean | null>(null);
  const billable = billableChoice ?? defaults.data?.billable ?? true;
  const [onSite, setOnSite] = useState(false);
  const [travelKm, setTravelKm] = useState('');
  const kmValue = onSite && travelKm.trim() !== '' ? Number(travelKm.replace(',', '.')) : null;
  const kmBad = kmValue !== null && !(Number.isFinite(kmValue) && kmValue >= 0 && kmValue <= 2000);

  const MIN = 60000;
  // Time before the last entry ended doesn't count: if that entry ends a few minutes ahead of
  // the clock, the ticker waits until the real time catches up to it.
  const waitingUntil = floorMs > active.now ? floorMs : null;
  const countedMs =
    floorMs > active.openedAt
      ? Math.min(active.milliseconds, Math.max(0, active.now - floorMs))
      : active.milliseconds;
  const minutes = Math.max(1, Math.ceil(countedMs / MIN));
  const endMs0 = Math.floor(active.now / MIN) * MIN;
  // Start is when the ticket was opened, or when the last entry ended if that is later; End
  // is now. Time away is left in for the person to trim.
  const startMs = Math.max(Math.floor(active.openedAt / MIN) * MIN, Math.ceil(floorMs / MIN) * MIN);
  const endMs = Math.max(endMs0, startMs + MIN);
  const now = new Date(endMs);
  const start = new Date(startMs);
  const timed: ScheduleValue = {
    date: today(start),
    start: formatClock(start.getHours() * 60 + start.getMinutes()),
    duration: formatDuration((endMs - startMs) / MIN),
    end: formatClock(now.getHours() * 60 + now.getMinutes()),
  };
  const when = typed ?? timed;

  return {
    logging,
    setLogging,
    when,
    /** True while the fields follow the timer. */
    following: typed === null,
    activeMinutes: minutes,
    spanMinutes: (endMs - startMs) / MIN,
    running: active.running,
    waitingUntil,
    edit: (field: keyof ScheduleValue, text: string) =>
      setTyped((v) => updateSchedule(v ?? timed, field, text, '0:15')),
    /** Sets Start or End to exactly the current minute (and the Day to today), never before the
     *  end of the person's last entry; Duration follows by the usual rules. */
    setToNow: (field: 'start' | 'end') => {
      const at = new Date();
      const minute =
        field === 'start'
          ? Math.max(Math.floor(at.getTime() / MIN) * MIN, Math.ceil(floorMs / MIN) * MIN)
          : Math.floor(at.getTime() / MIN) * MIN;
      const when = new Date(minute);
      const clockText = formatClock(when.getHours() * 60 + when.getMinutes());
      setTyped((v) => {
        let next = v ?? timed;
        if (field === 'start') {
          // The end is left for the person to give (a Duration, or End Now later): keeping the old
          // Duration would put End in the future, which the server refuses.
          next = updateSchedule(next, 'date', today(when), '0:15');
          next = updateSchedule(next, 'start', clockText, '0:15');
          return { ...next, duration: '', end: '' };
        }
        // Now can't be before the start on the same day (that would read as the next day).
        const startMinutes = clockMinutes(next.start);
        const wanted = when.getHours() * 60 + when.getMinutes();
        const yesterday = new Date(when);
        yesterday.setDate(yesterday.getDate() - 1);
        // Overnight work (Day is yesterday and now is before the start time) keeps its Day;
        // otherwise Now means today.
        const overnight =
          next.date === today(yesterday) && startMinutes !== null && wanted <= startMinutes;
        if (!overnight && next.date !== today(when)) {
          next = updateSchedule(next, 'date', today(when), '0:15');
        }
        const sameDay = next.date === today(when);
        const end =
          sameDay && startMinutes !== null && wanted <= startMinutes ? startMinutes + 1 : wanted;
        return updateSchedule(next, 'end', formatClock(end), '0:15');
      });
    },
    /** The ticket was left open for a long time and the strip started again. */
    restarted: active.restarts > 0,
    followTimer: () => setTyped(null),
    billable,
    setBillable,
    onSite,
    setOnSite,
    travelKm,
    setTravelKm,
    /** The kilometres typed are not a number from 0 to 2000. */
    kmBad,
    /** The customer's agreement, when it is known. */
    agreement: defaults.data?.agreement ?? null,
    /** The entry as it would be saved right now, or null while the times are incomplete. */
    request(): TimeEntryRequest | null {
      const times = entryTimes(when);
      return times
        ? {
            startedAt: times.startedAt.toISOString(),
            endedAt: times.endedAt.toISOString(),
            // Only sent when ticked by hand, so the server applies the agreement otherwise.
            ...(billableChoice === null ? {} : { billable: billableChoice }),
            onSite,
            ...(onSite && kmValue !== null && !kmBad ? { travelKm: kmValue } : {}),
          }
        : null;
    },
    /** After the message is sent: start counting afresh for the next one. */
    reset() {
      setTyped(null);
      setLogging(true);
      setBillable(null);
      setOnSite(false);
      setTravelKm('');
      void defaults.refetch();
      active.reset();
    },
  };
}

export type TimeLog = ReturnType<typeof useTimeLog>;

/** Says why time can't be logged, naming the entry it clashes with. */
export function describeCheck(result: Extract<TimeCheckResult, { ok: false }>): string {
  if (!result.clash) return result.reason;
  const s = new Date(result.clash.startedAt);
  const f = new Date(result.clash.endedAt);
  return `That overlaps time you logged on ${result.clash.reference} (${dayFormat.format(s)}, ${clock.format(s)} to ${clock.format(f)}). Change the start, end or day, then send again.`;
}

/** The "Log time" part of the reply box. */
export function TimeStrip({ log, error }: { log: TimeLog; error: string | null }) {
  const { when, logging } = log;
  const times = entryTimes(when);
  const minutes = times
    ? Math.ceil((times.endedAt.getTime() - times.startedAt.getTime()) / 60000)
    : 0;
  return (
    <fieldset className="grid gap-2 rounded-md border p-2" aria-label="Log time">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <label className="inline-flex items-center gap-1.5 font-medium">
          <input
            type="checkbox"
            checked={logging}
            onChange={(e) => log.setLogging(e.target.checked)}
          />
          Log time with this message
        </label>
        {logging && log.following && (
          <span className="text-xs text-muted-foreground" aria-live="off">
            {log.waitingUntil
              ? `starts counting at ${clock.format(log.waitingUntil)}`
              : `${formatMinutes(log.activeMinutes)} active · ${log.running ? 'timing' : 'paused, you were away'}`}
          </span>
        )}
        {logging && !log.following && (
          <button
            type="button"
            className="text-xs text-muted-foreground underline hover:text-foreground"
            onClick={log.followTimer}
          >
            Use the timer again
          </button>
        )}
      </div>
      {logging && (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="col-span-3 grid gap-1">
              <Label htmlFor="time-date">Day</Label>
              <Input
                id="time-date"
                type="date"
                value={when.date}
                onChange={(e) => log.edit('date', e.target.value)}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="time-start">Start</Label>
              <TimeField
                id="time-start"
                label="Start"
                value={when.start}
                onChange={(text) => log.edit('start', text)}
                onNow={() => log.setToNow('start')}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="time-duration">Duration</Label>
              <Input
                id="time-duration"
                inputMode="numeric"
                placeholder="0:15"
                value={when.duration}
                onChange={(e) => log.edit('duration', e.target.value)}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="time-end">End</Label>
              <TimeField
                id="time-end"
                label="End"
                value={when.end}
                onChange={(text) => log.edit('end', text)}
                onNow={() => log.setToNow('end')}
              />
            </div>
          </div>
          {log.restarted && log.following && (
            <p className="text-xs text-muted-foreground" role="status">
              The ticket was left open for a long time, so the timer started again from when you
              came back.
            </p>
          )}
          {log.following && log.spanMinutes - log.activeMinutes >= 2 && (
            <p className="text-xs text-muted-foreground">
              This includes about {formatMinutes(Math.round(log.spanMinutes - log.activeMinutes))}{' '}
              when you were away or on another ticket. Shorten the Duration to leave it out.
            </p>
          )}
          {times?.overnight && (
            <p className="text-xs text-muted-foreground" aria-live="polite">
              {formatMinutes(minutes)}, ending the next day ({dayFormat.format(times.endedAt)})
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="radiogroup"
              aria-label="Where"
              className="grid grid-cols-2 rounded-md border p-0.5 text-sm"
            >
              {[
                { value: false, label: 'Remote' },
                { value: true, label: 'On-site' },
              ].map((o) => (
                <button
                  key={o.label}
                  type="button"
                  role="radio"
                  aria-checked={log.onSite === o.value}
                  onClick={() => log.setOnSite(o.value)}
                  className={cn(
                    'rounded px-2 py-0.5',
                    log.onSite === o.value
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <label className="inline-flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={log.billable}
                onChange={(e) => log.setBillable(e.target.checked)}
              />
              Billable
            </label>
          </div>
          {log.onSite && (
            <label className="flex flex-wrap items-center gap-2 text-sm">
              Travel (km)
              <input
                inputMode="decimal"
                aria-label="Travel kilometres"
                className="h-8 w-20 rounded-md border bg-background px-2"
                value={log.travelKm}
                onChange={(e) => log.setTravelKm(e.target.value)}
              />
              <span className="text-xs text-muted-foreground">
                Travel is billed separately, per kilometre.
              </span>
            </label>
          )}
          {log.kmBad && (
            <p role="alert" className="text-sm text-destructive">
              Enter the kilometres as a number from 0 to 2000.
            </p>
          )}
          {log.agreement === 'managed' && !log.billable && (
            <p className="text-xs text-muted-foreground">
              Managed customer: time isn't billed by the hour. Tick Billable to change that.
            </p>
          )}
          {log.agreement === 'block_hours' && log.billable && (
            <p className="text-xs text-muted-foreground">
              This customer has block hours: billed time comes off their block first, and only what
              is beyond it is charged.
            </p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </fieldset>
  );
}
