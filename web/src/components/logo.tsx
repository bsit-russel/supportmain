import { cn } from '@/lib/utils';

/**
 * Pass title="" when the name is already shown next to it.
 *
 * The working SupportMain logo: a plus inside a circle, like the support or medic symbol in
 * games, in the Byte Size IT colours from byte-size.co.za: a teal (#008080) circle with a cyan
 * (#00C0C0) ring. Not red: a red cross on white is a protected emblem.
 */
export function Logo({ className, title = 'SupportMain' }: { className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      {...(title ? { role: 'img', 'aria-label': title } : { 'aria-hidden': true })}
      className={cn('size-8', className)}
    >
      <circle cx="16" cy="16" r="15" fill="#008080" />
      <circle cx="16" cy="16" r="13" fill="none" stroke="#00C0C0" strokeWidth="1.5" />
      <path d="M13 7.5h6v5.5h5.5v6H19v5.5h-6V19H7.5v-6H13z" fill="#fff" />
    </svg>
  );
}
