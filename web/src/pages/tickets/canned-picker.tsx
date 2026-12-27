import type { CannedResponseView } from '@supportmain/shared';
import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { useCannedResponses } from '@/lib/canned';
import { ACTIVE_ROW, useListKeys } from '@/lib/list-keys';
import { cn } from '@/lib/utils';

/**
 * Type-to-filter picker for canned responses. Choosing one hands its text back; the person
 * edits it in the reply box before sending.
 */
export function CannedPicker({ onPick }: { onPick: (response: CannedResponseView) => void }) {
  const responses = useCannedResponses();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const all = responses.data ?? [];
  const needle = text.trim().toLowerCase();
  const filtered = all.filter(
    (r) =>
      !needle || r.title.toLowerCase().includes(needle) || r.body.toLowerCase().includes(needle),
  );
  const matches = filtered.slice(0, 8);
  const choose = (r: CannedResponseView) => {
    onPick(r);
    setText('');
    setOpen(false);
  };
  const keys = useListKeys(matches.length, open, text, (i) => choose(matches[i]!), {
    labels: filtered.map((r) => r.title),
    text,
    setText,
    pick: (i) => choose(filtered[i]!),
  });
  if (responses.isSuccess && all.length === 0) return null;

  return (
    <div className="relative max-w-xs">
      <Input
        aria-label="Insert a canned response"
        placeholder="Insert a canned response…"
        role="combobox"
        aria-expanded={open && matches.length > 0}
        aria-controls="canned-options"
        autoComplete="off"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (keys.onKeyDown(e)) return;
          if (e.key === 'Escape') setOpen(false);
          if (e.key === 'Enter') {
            e.preventDefault();
            if (matches[0] && open) {
              onPick(matches[0]);
              setText('');
              setOpen(false);
            }
          }
        }}
      />
      {open && matches.length > 0 && (
        <ul
          id="canned-options"
          role="listbox"
          className="field-surface absolute z-50 mt-1 max-h-64 w-80 overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
        >
          {matches.map((r, i) => (
            <li
              key={r.id}
              role="option"
              aria-selected={false}
              // mousedown, so it happens before the box loses focus and closes.
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(r);
                setText('');
                setOpen(false);
              }}
              className={cn(
                'cursor-pointer rounded px-2 py-1.5 hover:bg-accent',
                i === keys.active && ACTIVE_ROW,
              )}
            >
              <span className="font-medium">{r.title}</span>
              {!r.shared && <span className="text-xs text-muted-foreground"> · personal</span>}
              <span className="block truncate text-xs text-muted-foreground">{r.body}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
