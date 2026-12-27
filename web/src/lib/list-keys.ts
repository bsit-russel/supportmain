import { useState, type KeyboardEvent } from 'react';

/**
 * Keyboard use of a suggestion list under a text box, the same everywhere: Down (or Tab)
 * moves to the next suggestion, Up (or Shift+Tab) to the previous one, and Enter fills the
 * highlighted one. Tab on the last suggestion moves on as usual. Call `onKeyDown` first;
 * when it returns true the key was used, otherwise carry on with the box's own keys.
 *
 * With `completion`, Tab first completes the typed text like a router terminal:
 * "J" with Jamie and Jason becomes "Ja"; "Jam" then fills Jamie.
 * Once nothing more can be completed, Tab goes through the suggestions as above.
 */
export function useListKeys(
  count: number,
  open: boolean,
  /** Changes whenever the typed text changes, so the highlight starts again. */
  resetKey: string,
  pick: (index: number) => void,
  completion?: {
    /** The text of each suggestion, in the same order as the suggestions. */
    labels: readonly string[];
    /** What has been typed so far. */
    text: string;
    /** Replaces the typed text with a longer start of the suggestions. */
    setText: (text: string) => void;
    /** Fills a suggestion by its place in `labels`, when `labels` lists more than are shown. */
    pick?: (index: number) => void;
  },
) {
  // The highlight belongs to the text it was made for: new text starts again.
  const [state, setState] = useState({ key: resetKey, index: -1 });
  const active = state.key === resetKey ? state.index : -1;
  const setActive = (update: (current: number) => number) =>
    setState((s) => ({ key: resetKey, index: update(s.key === resetKey ? s.index : -1) }));

  const onKeyDown = (e: KeyboardEvent<HTMLElement>): boolean => {
    if (!open || count === 0) return false;
    if (completion && e.key === 'Tab' && !e.shiftKey && active < 0 && completion.text !== '') {
      const typed = completion.text.toLowerCase();
      const starts = completion.labels
        .map((label, index) => ({ label, index }))
        .filter((c) => c.label.toLowerCase().startsWith(typed));
      if (starts.length === 1) {
        // Only one suggestion begins with it: fill it, unless it is already all typed.
        if (starts[0]!.label.toLowerCase() !== typed) {
          e.preventDefault();
          (completion.pick ?? pick)(starts[0]!.index);
          return true;
        }
      } else if (starts.length > 1) {
        let prefix = starts[0]!.label;
        for (const c of starts) {
          let n = 0;
          while (
            n < prefix.length &&
            n < c.label.length &&
            prefix[n]!.toLowerCase() === c.label[n]!.toLowerCase()
          )
            n++;
          prefix = prefix.slice(0, n);
        }
        if (prefix.length > typed.length) {
          e.preventDefault();
          completion.setText(prefix);
          return true;
        }
      } else if (
        completion.labels.length === 1 &&
        completion.labels[0]!.toLowerCase().includes(typed)
      ) {
        // The only suggestion left contains what was typed: fill it.
        e.preventDefault();
        (completion.pick ?? pick)(0);
        return true;
      }
    }
    const down = e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey && active < count - 1);
    const up = e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey && active > 0);
    if (down) {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, count - 1));
      return true;
    }
    if (up) {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
      return true;
    }
    if (e.key === 'Enter' && active >= 0 && active < count) {
      e.preventDefault();
      pick(active);
      setActive(() => -1);
      return true;
    }
    return false;
  };
  return { active, onKeyDown };
}

/** The look of the highlighted suggestion. */
export const ACTIVE_ROW = 'bg-accent';
