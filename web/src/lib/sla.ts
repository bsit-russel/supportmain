import type { TicketSla, TicketSlaClock, TicketView } from '@supportmain/shared';
import { useSyncExternalStore } from 'react';

/** How a clock looks right now: its warning colour comes from the times and the clock. */
export type SlaLevel = 'ok' | 'amber' | 'red' | 'breached' | 'paused' | 'met' | 'late';

export function slaLevel(clock: TicketSlaClock, now: number): SlaLevel {
  if (clock.state === 'met') return 'met';
  if (clock.state === 'late') return 'late';
  const at = (iso: string | null) => (iso === null ? Infinity : Date.parse(iso));
  if (at(clock.dueAt) <= now) return 'breached';
  if (clock.state === 'paused') return 'paused';
  if (at(clock.redAt) <= now) return 'red';
  if (at(clock.amberAt) <= now) return 'amber';
  return 'ok';
}

/**
 * The clock the list should show: the first response while it is still waiting for one,
 * otherwise the resolution clock.
 */
export function headlineClock(sla: TicketSla): {
  which: 'response' | 'resolution';
  clock: TicketSlaClock;
} {
  return sla.response.state === 'running'
    ? { which: 'response', clock: sla.response }
    : { which: 'resolution', clock: sla.resolution };
}

/** A short time such as "14:30", or "Mon 14:30" when it is not today. */
export function shortWhen(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', hour12: false });
  const sameDay = new Date(now).toDateString() === d.toDateString();
  if (sameDay) return time;
  const days = Math.abs(d.getTime() - now) / 86_400_000;
  const day = d.toLocaleDateString(
    'en-ZA',
    days < 6 ? { weekday: 'short' } : { day: 'numeric', month: 'short' },
  );
  return `${day} ${time}`;
}

/** Minutes as "4 h", "1 h 30 min" or "45 min". */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Minutes as "5h 17m", "45m" or "2h" (short, for the priority text). */
export function leftText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/**
 * The note after the priority name: "5h 17m left", "breached 1h 20m ago" or "paused" for the
 * clock the list follows; nothing for finished, cancelled and project tickets. `level` is the
 * clock's colour state, used to tint the text.
 */
export function priorityNote(t: TicketView, now: number): { text: string; level: SlaLevel } | null {
  if (!t.sla || t.status === 'cancelled') return null;
  const { clock } = headlineClock(t.sla);
  if (clock.state === 'met' || clock.state === 'late') return null;
  const level = slaLevel(clock, now);
  const left = clock.leftMinutes;
  if (left === null) return clock.state === 'paused' ? { text: 'paused', level } : null;
  // The colour follows the browser's clock and the minutes come from the server, so the two can
  // disagree for up to a minute around a deadline; the colour decides the wording.
  if (level === 'breached') {
    const ago = Math.abs(Math.min(left, 0));
    return { text: ago === 0 ? 'just breached' : `breached ${leftText(ago)} ago`, level };
  }
  if (clock.state === 'paused') return { text: 'paused', level };
  return { text: `${leftText(Math.max(left, 1))} left`, level };
}

// One shared timer re-colours every chip on the page, instead of one timer per chip.
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let current = Date.now();
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!timer) {
    current = Date.now();
    timer = setInterval(() => {
      current = Date.now();
      listeners.forEach((l) => l());
    }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** The current time, refreshed every 30 seconds. */
export function useNow(): number {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => current,
  );
}

/** Whether a ticket has an SLA to show. */
export const hasSla = (t: TicketView): t is TicketView & { sla: TicketSla } => t.sla !== null;
