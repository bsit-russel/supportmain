import { Paperclip } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * A small paperclip beside a ticket number when the ticket has files, like the Project marker.
 * Icon only; the tooltip says how many.
 */
export function AttachmentFlag({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  const label = count === 1 ? '1 attachment' : `${count} attachments`;
  return (
    <span
      title={label}
      className={cn('inline-flex items-center align-middle text-muted-foreground', className)}
    >
      <Paperclip className="size-3.5" aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}
