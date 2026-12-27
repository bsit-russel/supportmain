import { ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  /** Shown with a tick, for a choice among several. */
  checked?: boolean;
  /** A small title shown above this item, to start a new group. */
  heading?: string;
  /** Choices that open under this line when it is clicked (the menu stays open). */
  children?: MenuItem[];
}

/**
 * A button that opens a short list of choices. Nothing happens until a choice is clicked,
 * so a stray click on the button changes nothing. Closes on Escape or a click elsewhere.
 */
export function Menu({
  label,
  trigger,
  items,
  header,
  className,
}: {
  /** What the button is called for screen readers. */
  label: string;
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  items: MenuItem[];
  /** Optional text at the top of the menu, such as who is signed in. */
  header?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={box} className={cn('relative', className)}>
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="absolute right-0 z-50 mt-1 grid min-w-48 gap-0.5 rounded-md border bg-card p-1 text-card-foreground shadow-md"
        >
          {header && <div className="border-b px-2 pt-1 pb-2 text-sm">{header}</div>}
          {items.map((item) => (
            <div key={item.label} className="grid gap-0.5">
              {item.heading && (
                <p className="mt-1 border-t px-2 pt-2 text-xs font-medium text-muted-foreground">
                  {item.heading}
                </p>
              )}
              <button
                type="button"
                role={item.checked !== undefined ? 'menuitemradio' : 'menuitem'}
                aria-checked={item.checked !== undefined ? item.checked : undefined}
                aria-haspopup={item.children ? 'menu' : undefined}
                aria-expanded={item.children ? expanded === item.label : undefined}
                className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                onClick={() => {
                  if (item.children) {
                    setExpanded((e) => (e === item.label ? null : item.label));
                    return;
                  }
                  setOpen(false);
                  item.onSelect();
                }}
              >
                {item.icon}
                <span className="flex-1">{item.label}</span>
                {item.checked && <span aria-hidden>✓</span>}
                {item.children && (
                  <ChevronRight
                    aria-hidden
                    className={cn(
                      'size-4 transition-transform',
                      expanded === item.label && 'rotate-90',
                    )}
                  />
                )}
              </button>
              {item.children && expanded === item.label && (
                <div role="menu" aria-label={item.label} className="grid gap-0.5 pl-6">
                  {item.children.map((child) => (
                    <button
                      key={child.label}
                      type="button"
                      role="menuitem"
                      className="rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                      onClick={() => {
                        setOpen(false);
                        setExpanded(null);
                        child.onSelect();
                      }}
                    >
                      {child.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
