import type { AgentOption } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { forwardRef, useState, type ChangeEvent, type TextareaHTMLAttributes } from 'react';
import { api } from '@/lib/api';
import { ACTIVE_ROW, useListKeys } from '@/lib/list-keys';
import { cn } from '@/lib/utils';

/** The "@name" being typed just before the caret, if any (names can have spaces). */
export function mentionBeingTyped(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(?:^|\s)@([\p{L}'’-]*(?:\s[\p{L}'’-]*){0,2})$/u.exec(before);
  if (!m) return null;
  return { start: before.length - m[1]!.length - 1, query: m[1]! };
}

/** Whether the note still contains each mentioned person's "@name". */
export function stillMentioned(body: string, people: AgentOption[]): AgentOption[] {
  return people.filter((p) => body.includes(`@${p.displayName}`));
}

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
  value: string;
  onValue: (value: string) => void;
  /** People picked so far; the parent keeps them so it can send their IDs. */
  onMention: (person: AgentOption) => void;
};

/**
 * A text box for internal notes: typing @ and a few letters suggests colleagues. Down (or
 * Tab) moves through the suggestions and Enter fills the highlighted one, like every other
 * picker. Only people who work tickets are offered.
 */
export const MentionBox = forwardRef<HTMLTextAreaElement, Props>(function MentionBox(
  { value, onValue, onMention, className, ...rest },
  ref,
) {
  const people = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<AgentOption[]>('/colleagues'),
    staleTime: 60_000,
    retry: false,
  });
  const [caret, setCaret] = useState(0);
  const [closed, setClosed] = useState(false);
  const typing = mentionBeingTyped(value, caret);
  const needle = typing?.query.trim().toLowerCase() ?? '';
  const filtered = typing
    ? (people.data ?? []).filter((p) => !needle || p.displayName.toLowerCase().includes(needle))
    : [];
  const matches = filtered.slice(0, 6);
  const open = typing !== null && matches.length > 0 && !closed;

  const choose = (person: AgentOption) => {
    if (!typing) return;
    const end = typing.start + 1 + typing.query.length;
    const next = `${value.slice(0, typing.start)}@${person.displayName} ${value.slice(end)}`;
    onValue(next);
    onMention(person);
    const position = typing.start + person.displayName.length + 2;
    setCaret(position);
    setClosed(false);
  };
  const keys = useListKeys(matches.length, open, typing?.query ?? '', (i) => choose(matches[i]!), {
    labels: filtered.map((p) => p.displayName),
    pick: (i) => choose(filtered[i]!),
    text: typing?.query ?? '',
    setText: (query) => {
      if (!typing) return;
      const end = typing.start + 1 + typing.query.length;
      onValue(`${value.slice(0, typing.start)}@${query}${value.slice(end)}`);
      setCaret(typing.start + 1 + query.length);
    },
  });

  const track = (e: { currentTarget: HTMLTextAreaElement }) =>
    setCaret(e.currentTarget.selectionStart);

  return (
    <div className="relative">
      <textarea
        ref={ref}
        {...rest}
        value={value}
        className={className}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
          onValue(e.target.value);
          setCaret(e.target.selectionStart);
          setClosed(false);
        }}
        onKeyUp={track}
        onClick={track}
        onKeyDown={(e) => {
          if (keys.onKeyDown(e)) return;
          if (e.key === 'Escape' && open) {
            e.stopPropagation();
            setClosed(true);
          }
        }}
      />
      {open && (
        <ul
          role="listbox"
          aria-label="People to mention"
          className="field-surface absolute bottom-full z-50 mb-1 max-h-56 w-64 overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
        >
          {matches.map((p, i) => (
            <li
              key={p.id}
              role="option"
              aria-selected={i === keys.active}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(p);
              }}
              className={cn(
                'cursor-pointer rounded px-2 py-1.5 hover:bg-accent',
                i === keys.active && ACTIVE_ROW,
              )}
            >
              {p.displayName}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
