import { useEffect, useState } from 'react';
import { clockText } from './quick-time';

/**
 * The date and time widget. Like the greeting it uses the
 * browser's clock, hours and minutes only.
 */
export function ClockModule({ w, h }: { w: number; h: number }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    // Checked every few seconds so the minute changes on time without redrawing every second.
    const timer = setInterval(() => setNow(new Date()), 5_000);
    return () => clearInterval(timer);
  }, []);
  const big = w * h > 1;
  return (
    <div className="grid h-full content-center justify-items-center gap-1 text-center">
      <time
        dateTime={now.toISOString()}
        className={
          big ? 'text-5xl font-semibold tabular-nums' : 'text-4xl font-semibold tabular-nums'
        }
      >
        {clockText(now)}
      </time>
      <span className="text-sm font-medium">{now.toLocaleDateString([], { weekday: 'long' })}</span>
      <span className="text-sm text-muted-foreground">
        {now.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })}
      </span>
    </div>
  );
}
