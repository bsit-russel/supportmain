import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';

/**
 * A page section whose heading is a button that opens and closes it, so long pages (customers
 * with many contacts, the SLA settings) need less scrolling. `actions` stay visible beside the
 * heading when closed. A closed section doesn't draw its contents, so nothing in it loads.
 */
export function CollapsibleSection({
  id,
  title,
  defaultOpen = false,
  actions,
  children,
}: {
  id: string;
  title: string;
  defaultOpen?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section aria-labelledby={`${id}-heading`} className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id={`${id}-heading`} className="font-medium">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1.5 rounded text-left hover:text-primary focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <Chevron className="size-4 shrink-0" aria-hidden />
            {title}
          </button>
        </h2>
        {actions}
      </div>
      {open && (
        <div id={`${id}-body`} className="grid gap-2">
          {children}
        </div>
      )}
    </section>
  );
}
