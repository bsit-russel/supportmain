import type { TicketKind } from '@supportmain/shared';
import { FolderKanban } from 'lucide-react';
import { cn } from '@/lib/utils';

/** What each kind is called. */
export const KIND_LABELS: Record<TicketKind, string> = {
  service: 'Service',
  project: 'Project',
};

/** The tags every ticket carries for its kind; they can't be added or removed by hand. */
export const KIND_TAG_NAMES: string[] = Object.values(KIND_LABELS);

/** Whether a tag is Project or Service, ignoring capitals. */
export const isKindTag = (tag: string): boolean =>
  KIND_TAG_NAMES.some((k) => k.toLowerCase() === tag.toLowerCase());

/**
 * Marks a project ticket with its own icon and colour.
 * Service tickets, the usual kind, show nothing so lists stay quiet.
 */
export function KindBadge({ kind, className }: { kind: TicketKind; className?: string }) {
  if (kind !== 'project') return null;
  return (
    <span
      title="Project ticket"
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-violet-100 px-1.5 py-0.5 align-middle text-xs font-medium text-violet-800 dark:bg-violet-950 dark:text-violet-200',
        className,
      )}
    >
      <FolderKanban className="size-3" aria-hidden />
      <span>Project</span>
    </span>
  );
}
