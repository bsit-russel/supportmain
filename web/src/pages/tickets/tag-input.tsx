import { ACTIVE_ROW, useListKeys } from '@/lib/list-keys';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useId, useState } from 'react';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { isKindTag } from '@/components/kind-badge';

/**
 * Tags as removable chips, with a box that suggests tags already in use. Typing a new name
 * and pressing Enter (or a comma) adds it, so new tags can be made at any time.
 */
export function TagInput({
  label,
  value,
  onChange,
  allowNew = true,
  disabled = false,
  fixed = [],
  className,
}: {
  label: string;
  value: string[];
  onChange: (tags: string[]) => void;
  /** False for a filter, where only tags in use make sense. */
  allowNew?: boolean;
  disabled?: boolean;
  /** Tags shown but not removable (a ticket's Project or Service tag). */
  fixed?: string[];
  className?: string;
}) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const listId = useId();
  const typed = text.trim().replace(/\s+/g, ' ');
  const suggestions = useQuery({
    queryKey: ['tags', typed],
    queryFn: () => api<string[]>(`/tags?q=${encodeURIComponent(typed)}`),
    enabled: focused,
    staleTime: 30_000,
  });
  const has = (tag: string) =>
    [...value, ...fixed].some((t) => t.toLowerCase() === tag.toLowerCase());
  const options = (suggestions.data ?? [])
    .filter((t) => !has(t) && !(fixed.length > 0 && isKindTag(t)))
    .slice(0, 8);
  const exact = (suggestions.data ?? []).some((t) => t.toLowerCase() === typed.toLowerCase());

  const add = (tag: string) => {
    const clean = tag.trim().replace(/\s+/g, ' ');
    setText('');
    if (!clean || has(clean) || clean.length > 50) return;
    onChange([...value, clean]);
  };
  const remove = (tag: string) => onChange(value.filter((t) => t !== tag));
  const offerNew =
    allowNew && typed !== '' && !exact && !has(typed) && !(fixed.length > 0 && isKindTag(typed));
  const keys = useListKeys(
    options.length + (offerNew ? 1 : 0),
    focused,
    text,
    (i) => add(i < options.length ? options[i]! : typed),
    // Only the existing tags complete; the "new tag" line is never filled by Tab.
    { labels: options, text, setText },
  );

  return (
    <div className={cn('grid gap-1.5', className)}>
      {(value.length > 0 || fixed.length > 0) && (
        <ul className="flex flex-wrap gap-1" aria-label={label}>
          {fixed.map((tag) => (
            <li
              key={`fixed-${tag}`}
              title="Added automatically and can't be removed"
              className="inline-flex items-center rounded-full border bg-accent/70 px-2 py-0.5 text-xs font-medium"
            >
              {tag}
            </li>
          ))}
          {value.map((tag) => (
            <li
              key={tag}
              className="inline-flex items-center gap-1 rounded-full border bg-accent/40 py-0.5 pr-1 pl-2 text-xs"
            >
              {tag}
              <button
                type="button"
                className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={`Remove tag ${tag}`}
                disabled={disabled}
                onClick={() => remove(tag)}
              >
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="relative">
        <Input
          aria-label={
            allowNew ? `Add a tag to ${label.toLowerCase()}` : `Filter by ${label.toLowerCase()}`
          }
          aria-controls={listId}
          placeholder={allowNew ? 'Add a tag…' : 'Filter by tag…'}
          value={text}
          disabled={disabled}
          onChange={(e) => {
            const v = e.target.value;
            // A comma finishes the tag, as in most tag boxes.
            if (allowNew && v.includes(',')) {
              v.split(',').slice(0, -1).forEach(add);
              setText(v.split(',').at(-1) ?? '');
            } else setText(v);
          }}
          onFocus={() => setFocused(true)}
          // Wait a moment so a click on a suggestion still lands.
          onBlur={() => setTimeout(() => setFocused(false), 150)}
          onKeyDown={(e) => {
            if (keys.onKeyDown(e)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              const match = options.find((t) => t.toLowerCase() === typed.toLowerCase());
              if (match) add(match);
              else if (allowNew) add(typed);
              else if (options[0]) add(options[0]);
            } else if (e.key === 'Backspace' && !text && value.length) {
              remove(value.at(-1)!);
            }
          }}
        />
        {focused && (options.length > 0 || (allowNew && typed && !exact)) && (
          <ul
            id={listId}
            className="field-surface absolute inset-x-0 top-full z-50 mt-1 grid max-h-60 overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
          >
            {options.map((t, i) => (
              <li key={t}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={cn(
                    'w-full rounded px-2 py-1 text-left hover:bg-accent',
                    i === keys.active && ACTIVE_ROW,
                  )}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => add(t)}
                >
                  {t}
                </button>
              </li>
            ))}
            {offerNew && (
              <li>
                <button
                  type="button"
                  tabIndex={-1}
                  className={cn(
                    'w-full rounded px-2 py-1 text-left hover:bg-accent',
                    keys.active === options.length && ACTIVE_ROW,
                  )}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => add(typed)}
                >
                  Add new tag “{typed}”
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
}
