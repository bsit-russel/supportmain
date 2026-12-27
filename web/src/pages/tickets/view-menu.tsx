import type { TicketListPrefs } from '@supportmain/shared';
import { Check, Eye } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { LAYOUT_LABELS, LAYOUTS, VIP_FIRST_LAYOUTS } from '@/lib/list-prefs';
import { cn } from '@/lib/utils';

/** A block of buttons stacked with no gap, sharing one outline. */
function Stack({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <p className="px-1 text-xs font-medium text-muted-foreground">{label}</p>
      <div
        role="group"
        aria-label={label}
        className="grid divide-y overflow-hidden rounded-md border"
      >
        {children}
      </div>
    </div>
  );
}

function StackButton({
  checked,
  role = 'menuitemradio',
  onClick,
  children,
}: {
  checked: boolean;
  role?: 'menuitemradio' | 'menuitemcheckbox';
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={checked}
      onClick={onClick}
      className={cn(
        'flex items-center justify-between gap-2 px-2 py-2 text-left text-sm hover:bg-accent/60',
        checked && 'bg-accent font-medium text-accent-foreground',
      )}
    >
      <span>{children}</span>
      {checked && <Check className="size-4" aria-hidden />}
    </button>
  );
}

/**
 * The eye button: one list for how tickets are laid out, and below it the options that go
 * with that layout. Choices are saved to the person's profile as they are made.
 */
export function ViewMenu({
  prefs,
  onChange,
  lists,
  listId,
  onChooseList,
}: {
  prefs: TicketListPrefs;
  onChange: (patch: Partial<TicketListPrefs>) => void;
  /** The ready-made ticket lists (My open tickets, Closed and so on). */
  lists: { id: string; label: string }[];
  listId: string;
  onChooseList: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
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

  const table = prefs.layout === 'table';
  const canVip = VIP_FIRST_LAYOUTS.includes(prefs.layout);

  return (
    <div ref={box} className="relative">
      <Button
        variant="outline"
        size="icon"
        aria-label="Change how tickets are shown"
        aria-haspopup="menu"
        aria-expanded={open}
        title={`View: ${LAYOUT_LABELS[prefs.layout]}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Eye />
      </Button>
      {open && (
        <div
          role="menu"
          aria-label="Ticket view"
          className="absolute right-0 z-50 mt-1 grid max-h-[80vh] w-72 gap-2 overflow-y-auto rounded-md border bg-card p-2 text-card-foreground shadow-md"
        >
          <Stack label="Show">
            {lists.map((l) => (
              <StackButton
                key={l.id}
                checked={listId === l.id}
                onClick={() => {
                  onChooseList(l.id);
                  setOpen(false);
                }}
              >
                {l.label}
              </StackButton>
            ))}
          </Stack>

          <Stack label="View as">
            {LAYOUTS.map((l) => (
              <StackButton
                key={l}
                checked={prefs.layout === l}
                onClick={() => onChange({ layout: l })}
              >
                {LAYOUT_LABELS[l]}
              </StackButton>
            ))}
          </Stack>

          {(canVip || table) && (
            <Stack label="Options">
              {canVip && (
                <StackButton
                  role="menuitemcheckbox"
                  checked={prefs.vipFirst}
                  onClick={() => onChange({ vipFirst: !prefs.vipFirst })}
                >
                  VIP tickets first
                </StackButton>
              )}
              {table && (
                <StackButton
                  role="menuitemcheckbox"
                  checked={prefs.wrap}
                  onClick={() => onChange({ wrap: !prefs.wrap })}
                >
                  Wrap long text (otherwise clipped)
                </StackButton>
              )}
            </Stack>
          )}
        </div>
      )}
    </div>
  );
}
