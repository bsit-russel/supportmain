import { Crown } from 'lucide-react';

/** A small gold crown beside a VIP contact's name. */
export function VipStar({ className = 'size-3.5' }: { className?: string }) {
  return (
    <span title="VIP contact" className="relative -top-0.5 inline-flex shrink-0 align-middle">
      <Crown
        aria-label="VIP"
        className={`${className} fill-amber-400 text-amber-500 dark:text-amber-400`}
      />
    </span>
  );
}
