import type { ContactSuggestion } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useDebounced } from '@/lib/debounce';
import { ACTIVE_ROW, useListKeys } from '@/lib/list-keys';
import { cn } from '@/lib/utils';

export const MAX_COPIED = 10;
const ADDRESS = /^[^\s@<>",;()[\]\\]{1,64}@[^\s@<>",;()[\]\\]{1,255}\.[a-z]{2,}$/i;

/**
 * Cc on a public reply, as Gmail does it: the addresses are chips inside the one field, you
 * click in and type to add (suggestions from saved contacts; Enter, comma, semicolon, space,
 * Tab or leaving the field confirms) and remove a chip with its x or with Backspace in an
 * empty box. `blocked` names addresses that may not be used here, with the reason.
 */
export function AddressChips({
  label,
  value,
  onChange,
  blocked,
  onDraft,
}: {
  label: string;
  value: string[];
  onChange: (next: string[]) => void;
  blocked: Record<string, string>;
  /** Tells the page what is typed but not yet an address, so Send can wait for it. */
  onDraft?: (text: string) => void;
}) {
  const id = useId();
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typing = useDebounced(text.trim(), 200);
  const suggestions = useQuery({
    queryKey: ['customers', 'suggestions', typing],
    queryFn: () =>
      api<ContactSuggestion[]>(`/customers/suggestions?q=${encodeURIComponent(typing)}`),
    enabled: focused && typing.length >= 2,
    staleTime: 30_000,
  });
  const options = (suggestions.data ?? []).filter(
    (c) => !value.includes(c.email.toLowerCase()) && !blocked[c.email.toLowerCase()],
  );

  /** Why an address can't be added to this list, or null if it can. */
  const problem = (raw: string, list: string[]): string | null => {
    const address = raw.trim().toLowerCase();
    if (!ADDRESS.test(address)) return `${raw.trim()} is not a valid email address.`;
    if (blocked[address]) return `${address} ${blocked[address]}.`;
    if (list.includes(address)) return `${address} is already in ${label}.`;
    if (list.length >= MAX_COPIED) return `${label} can have at most ${MAX_COPIED} addresses.`;
    return null;
  };
  const add = (raw: string): boolean => {
    const why = problem(raw, value);
    if (why) {
      setError(why);
      return false;
    }
    onChange([...value, raw.trim().toLowerCase()]);
    return true;
  };
  /**
   * Confirms what is typed. Several addresses pasted together are added one by one: the good
   * ones before a bad one are kept, and the rest stays in the box with the reason.
   */
  const confirm = (typed = text, quiet = false) => {
    setError(null);
    const parts = typed.split(/[,;\s]+/).filter(Boolean);
    let list = value;
    for (const [index, part] of parts.entries()) {
      const why = problem(part, list);
      if (why) {
        if (list !== value) onChange(list);
        setText(parts.slice(index).join(', '));
        if (!quiet) setError(why);
        return;
      }
      list = [...list, part.toLowerCase()];
    }
    if (list !== value) onChange(list);
    setText('');
  };
  const pick = (c: ContactSuggestion) => {
    if (add(c.email)) {
      setText('');
      setError(null);
    }
  };
  const keys = useListKeys(options.length, focused, text, (i) => pick(options[i]!), {
    labels: options.map((c) => c.email),
    text,
    setText,
  });

  const input = useRef<HTMLInputElement>(null);
  useEffect(() => onDraft?.(text), [text, onDraft]);
  return (
    <div className="grid gap-1">
      <div className="relative">
        <div
          className={cn(
            'field-surface field-focus flex min-h-9 w-full cursor-text flex-wrap items-center gap-1 rounded-md border border-input bg-card px-2 py-1 text-sm shadow-xs',
            'focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50',
            error && 'border-destructive',
          )}
          onClick={() => input.current?.focus()}
        >
          <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
            {label}
          </label>
          {value.map((address) => (
            <span
              key={address}
              className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-xs"
            >
              <span className="break-all">{address}</span>
              <button
                type="button"
                className="inline-flex items-center rounded-full hover:text-destructive"
                aria-label={`Remove ${address} from ${label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(value.filter((a) => a !== address));
                  input.current?.focus();
                }}
              >
                <X className="size-3" aria-hidden />
              </button>
            </span>
          ))}
          <input
            ref={input}
            id={id}
            inputMode="email"
            autoComplete="off"
            className="min-w-32 flex-1 bg-transparent py-0.5 outline-none"
            placeholder={value.length ? '' : 'Add people to copy in'}
            value={text}
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              const v = e.target.value;
              setError(null);
              if (/[,;\s]$/.test(v) && v.trim()) {
                confirm(v);
                return;
              }
              setText(v.replace(/^[,;\s]+/, ''));
            }}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text');
              if (/[,;\s]/.test(pasted.trim())) {
                e.preventDefault();
                confirm(`${text}${pasted}`);
              }
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              // Typed but not confirmed: keep it rather than lose it when the reply is sent.
              if (text.trim()) confirm(text);
            }}
            onKeyDown={(e) => {
              if (keys.onKeyDown(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                if (text.trim()) confirm();
              } else if (e.key === 'Tab' && text.trim() && !e.shiftKey) {
                confirm(text);
              } else if (e.key === 'Backspace' && !text && value.length) {
                onChange(value.slice(0, -1));
              }
            }}
          />
        </div>
        {focused && options.length > 0 && (
          <ul
            aria-label="Matching contacts"
            className="field-surface absolute inset-x-0 top-full z-50 mt-1 grid max-h-60 overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
          >
            {options.map((c, i) => (
              <li key={c.email}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={cn(
                    'w-full rounded px-2 py-1 text-left hover:bg-accent',
                    i === keys.active && ACTIVE_ROW,
                  )}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(c)}
                >
                  <span className="block truncate">{c.displayName ?? c.email}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {c.displayName && `${c.email}`}
                    {c.company && `${c.displayName ? ' · ' : ''}${c.company}`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
