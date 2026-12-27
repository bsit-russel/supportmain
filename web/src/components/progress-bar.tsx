import { cn } from '@/lib/utils';

/** A thin progress bar for a project's plan (ticked subtasks out of all of them). */
export function ProgressBar({
  done,
  total,
  label,
  className,
}: {
  done: number;
  total: number;
  /** What it measures, for screen readers. */
  label: string;
  className?: string;
}) {
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      title={`${percent}% (${done} of ${total})`}
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-muted', className)}
    >
      <div
        className={cn('h-full rounded-full', percent === 100 ? 'bg-emerald-600' : 'bg-violet-600')}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
