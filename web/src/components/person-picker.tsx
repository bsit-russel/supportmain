import { Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { StatusDot } from '@/components/status-dot';
import { Input } from '@/components/ui/input';
import { ACTIVE_ROW, useListKeys } from '@/lib/list-keys';
import { usePresence } from '@/lib/presence';
import { cn } from '@/lib/utils';

export interface PickerPerson {
  id: string;
  displayName: string;
  /** A second line under the name, such as their team. */
  detail?: string;
}

/**
 * Type-to-filter picker for people, the standard for lists of people across the software:
 * typing narrows the list, Enter picks the first match, and clicking a name picks it. Shows the
 * chosen person's name in the box.
 *
 * With `confirm` (for boxes where picking someone does something straight away, such as
 * adding a watcher), picking only fills the name in; a second step, Enter or the button,
 * confirms it. Typing again or Escape cancels.
 */
export function PersonPicker({
  people,
  value,
  onPick,
  label,
  placeholder = 'Type a name…',
  confirm = false,
}: {
  people: PickerPerson[];
  value: PickerPerson | null;
  onPick: (person: PickerPerson) => void;
  label: string;
  placeholder?: string;
  /** Asks for a second step before onPick runs: Enter, or the + button. */
  confirm?: boolean;
}) {
  const listId = useId();
  // Everyone's status, so a person's dot shows beside their name.
  // Teams and other non-people items have no entry and show no dot.
  const presence = usePresence();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const needle = text.trim().toLowerCase();
  const filtered = people.filter((p) => !needle || p.displayName.toLowerCase().includes(needle));
  const matches = filtered.slice(0, 8);
  const [pending, setPending] = useState<PickerPerson | null>(null);
  const finish = (person: PickerPerson) => {
    onPick(person);
    setText('');
    setPending(null);
    setOpen(false);
  };
  const choose = (person: PickerPerson) => {
    if (!confirm) return finish(person);
    setPending(person);
    setText(person.displayName);
    setOpen(false);
  };

  const keys = useListKeys(matches.length, open, text, (i) => choose(matches[i]!), {
    // Completion looks at every match, not only the eight shown.
    labels: filtered.map((p) => p.displayName),
    text,
    setText,
    pick: (i) => choose(filtered[i]!),
  });

  return (
    <div className="relative w-64">
      <Input
        aria-label={label}
        className={pending && confirm ? 'pr-9' : undefined}
        placeholder={open || !value ? placeholder : value.displayName}
        role="combobox"
        aria-expanded={open && matches.length > 0}
        aria-controls={listId}
        autoComplete="off"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setPending(null);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setText('');
          setPending(null);
        }}
        onKeyDown={(e) => {
          if (keys.onKeyDown(e)) return;
          if (e.key === 'Escape') {
            // Closing the suggestions must not also close a dialog the box sits in.
            if ((open && matches.length > 0) || pending) e.stopPropagation();
            setOpen(false);
            if (pending) {
              setPending(null);
              setText('');
            }
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            if (pending) finish(pending);
            else if (matches[0] && open) choose(matches[0]);
          }
        }}
      />
      {pending && confirm && (
        <button
          type="button"
          // mousedown, so it happens before the box loses focus and forgets the choice.
          onMouseDown={(e) => {
            e.preventDefault();
            finish(pending);
          }}
          aria-label={`Add ${pending.displayName}`}
          title={`Add ${pending.displayName}`}
          className="absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded bg-primary text-primary-foreground hover:bg-primary/90"
        >
          <Plus className="size-3.5" aria-hidden />
        </button>
      )}
      {open && matches.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="field-surface absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
        >
          {matches.map((p, i) => (
            <li
              key={p.id}
              role="option"
              aria-selected={p.id === value?.id}
              // mousedown, so it happens before the box loses focus and closes.
              onMouseDown={(e) => {
                e.preventDefault();
                choose(p);
              }}
              className={cn(
                'cursor-pointer rounded px-2 py-1.5 hover:bg-accent',
                i === keys.active && ACTIVE_ROW,
              )}
            >
              <span className="flex items-center gap-1.5">
                {presence[p.id] && <StatusDot status={presence[p.id]!} />}
                <span>{p.displayName}</span>
              </span>
              {p.detail && (
                <span
                  className={cn('block text-xs text-muted-foreground', presence[p.id] && 'pl-4')}
                >
                  {p.detail}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
