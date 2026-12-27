import type { BlockStatus } from '@supportmain/shared';
import { TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';

const TEXT: Record<BlockStatus, string> = {
  low: 'Block hours low',
  used_up: 'Block hours used up',
};

/**
 * A visual warning on a block-hours customer: "low" is amber, and
 * "used up" red, which means new time is charged by the hour. `banner` is the wider version
 * under the customer's name.
 */
export function BlockBadge({ status, banner = false }: { status: BlockStatus; banner?: boolean }) {
  return (
    <span
      role="status"
      className={cn(
        'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium',
        status === 'low'
          ? 'border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300'
          : 'border-red-500/50 bg-red-500/10 text-red-800 dark:text-red-300',
        banner && 'mt-2 text-sm',
      )}
    >
      <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
      {TEXT[status]}
      {banner && (status === 'low' ? ': it is running low.' : ': new time is charged by the hour.')}
    </span>
  );
}
