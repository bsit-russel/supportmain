import type { TicketSla } from '@supportmain/shared';
import { shortWhen, slaLevel, useNow, type SlaLevel } from '@/lib/sla';
import { cn } from '@/lib/utils';

const STYLES: Record<SlaLevel, string> = {
  ok: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  amber: 'bg-yellow-100 text-yellow-900 dark:bg-yellow-950 dark:text-yellow-200',
  red: 'bg-orange-100 text-orange-900 dark:bg-orange-950 dark:text-orange-200',
  breached: 'bg-red-600 text-white dark:bg-red-700',
  paused: 'bg-muted text-muted-foreground',
  met: 'bg-muted text-muted-foreground',
  late: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
};

const WORDS: Record<SlaLevel, string> = {
  ok: 'On track',
  amber: 'Yellow warning',
  red: 'Amber warning',
  breached: 'Breached',
  paused: 'Paused',
  met: 'Met',
  late: 'Missed',
};

/** Both clocks in full, for the ticket page. */
export function SlaDetail({ sla }: { sla: TicketSla }) {
  const now = useNow();
  const line = (label: string, clock: TicketSla['response']) => {
    const level = slaLevel(clock, now);
    if (!clock.dueAt && (level === 'ok' || level === 'amber' || level === 'red')) return null;
    return (
      <div className="flex items-center justify-between gap-2" key={label}>
        <span className="text-muted-foreground">{label}</span>
        <span
          className={cn(
            'rounded-full px-1.5 py-0.5 text-xs font-medium whitespace-nowrap',
            STYLES[level],
          )}
          title={WORDS[level]}
        >
          {level === 'met'
            ? 'Met'
            : level === 'late'
              ? 'Missed'
              : level === 'paused'
                ? 'Paused'
                : `${level === 'breached' ? 'Was due' : 'By'} ${shortWhen(clock.dueAt!, now)}`}
        </span>
      </div>
    );
  };
  return (
    <div className="grid gap-1 text-sm">
      {line('First response', sla.response)}
      {line('Resolution', sla.resolution)}
      <span className="text-xs text-muted-foreground">
        {sla.always ? 'Counts every hour (24/7).' : 'Counts business hours only.'}
      </span>
    </div>
  );
}
