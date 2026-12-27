import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

/** The open dialogs, innermost last: Escape closes only the innermost one. */
const open: object[] = [];

/** A box over the page, closed with its Close button or Escape. */
export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  huge = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** A wider box, for windows with several sections. */
  wide?: boolean;
  /** The widest box, for previewing a file. */
  huge?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // Kept in a ref so a new onClose on each render doesn't move the focus back to the panel.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const me = {};
    open.push(me);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open[open.length - 1] === me) close.current();
    };
    document.addEventListener('keydown', onKey);
    // Put the keyboard focus in the dialog, and give it back afterwards.
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      open.splice(open.indexOf(me), 1);
      before?.focus();
    };
  }, []);

  return (
    // A click outside does nothing, so a stray click can't throw away what was typed.
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2.5">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={`grid grid-cols-[minmax(0,1fr)] max-h-[calc(100svh-2rem)] w-full ${huge ? 'max-w-5xl' : wide ? 'max-w-2xl' : 'max-w-md'} gap-2.5 overflow-y-auto rounded-lg border bg-card p-4 text-card-foreground shadow-lg outline-none`}
      >
        <div className="flex items-start justify-between gap-2.5">
          <h2 className="text-lg font-semibold">{title}</h2>
          <Button variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
            <X />
          </Button>
        </div>
        {children}
      </div>
    </div>
  );
}
