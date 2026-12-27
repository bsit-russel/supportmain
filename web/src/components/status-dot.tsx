import type { PresenceStatus } from '@supportmain/shared';
import { STATUS_LABEL } from '@/lib/presence';
import { cn } from '@/lib/utils';

/**
 * The little status circle: green Online, yellow Away, blue
 * Lunch, red with a white bar like a no-entry sign for Do not disturb, and Offline as an
 * outline only with a black centre.
 */
export function StatusDot({
  status,
  className,
  label = true,
}: {
  status: PresenceStatus;
  className?: string;
  /** Names the status for screen readers; turn off where the status is already written out. */
  label?: boolean;
}) {
  return (
    <svg
      viewBox="0 0 10 10"
      className={cn('inline-block size-2.5 shrink-0 align-middle', className)}
      role={label ? 'img' : undefined}
      aria-label={label ? STATUS_LABEL[status] : undefined}
      aria-hidden={label ? undefined : true}
      data-status={status}
    >
      {status === 'offline' ? (
        <circle cx="5" cy="5" r="4" fill="#000" stroke="#9ca3af" strokeWidth="1.6" />
      ) : (
        <>
          <circle
            cx="5"
            cy="5"
            r="5"
            fill={
              status === 'online'
                ? '#22c55e'
                : status === 'away'
                  ? '#eab308'
                  : status === 'lunch'
                    ? '#3b82f6'
                    : '#dc2626'
            }
          />
          {status === 'dnd' && <rect x="2" y="4.1" width="6" height="1.8" rx="0.4" fill="#fff" />}
        </>
      )}
    </svg>
  );
}

/** Puts a status dot on the bottom right of an avatar. */
export function AvatarStatus({ status }: { status: PresenceStatus | undefined }) {
  if (!status) return null;
  return (
    <span className="absolute -right-1 -bottom-1 flex rounded-full bg-background p-px">
      <StatusDot status={status} className="size-2.5" />
    </span>
  );
}
