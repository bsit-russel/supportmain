import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Check, Loader2, Save, Undo2 } from 'lucide-react';
import { useUnsavedGuard } from '@/lib/unsaved';

/**
 * The Save control of a big settings page:
 * one small rectangle of two squares, Undo and a floppy-disk Save, floating in the right margin
 * at about a third of the window's height, directly against the right edge of the page's content
 * and staying put while the page scrolls, so it is a
 * quick visual cue that something is unsaved. It shows only while something has changed, and a
 * tick for a moment after a save. Small forms and dialogs keep
 * their Save button in place. It only ever saves the form it belongs to: sections that save by
 * themselves stay outside it.
 */
export function SaveBar({
  dirty,
  pending,
  saved,
  disabled = false,
  onSave,
  onUndo,
  note,
}: {
  dirty: boolean;
  pending: boolean;
  /** The last save worked (shown briefly once nothing is waiting). */
  saved: boolean;
  disabled?: boolean;
  onSave: () => void;
  onUndo?: () => void;
  /** Something to tell the person next to the buttons, such as what is missing. */
  note?: ReactNode;
}) {
  // "Saved" is flashed when a save finishes (not every time the bar is shown again).
  const [wasSaved, setWasSaved] = useState(saved);
  const [flash, setFlash] = useState(false);
  if (saved !== wasSaved) {
    setWasSaved(saved);
    setFlash(saved);
  }
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(false), 2500);
    return () => clearTimeout(timer);
  }, [flash]);
  // Pages that have a Save control keep a strip free at the right of the page for it, so it never
  // sits over content (see `html[data-save-bar] main` in index.css).
  useEffect(() => {
    document.documentElement.dataset.saveBar = '';
    return () => {
      delete document.documentElement.dataset.saveBar;
    };
  }, []);
  // Leaving with changes waiting asks first (not while saving: a save may itself move on).
  useUnsavedGuard(dirty && !pending);
  const left = useContentEdge();
  const showSaved = flash && !dirty;
  if (!dirty && !pending && !showSaved) return null;
  const square =
    'flex size-9 items-center justify-center text-sm focus-visible:z-10 focus-visible:outline-2 disabled:opacity-50';
  return (
    <div
      role="region"
      aria-label="Save changes"
      className={`fixed top-[38%] z-40 grid max-w-56 gap-1 ${left === null ? 'right-2 justify-items-end' : 'justify-items-start'}`}
      style={left === null ? undefined : { left }}
    >
      <div className="flex overflow-hidden rounded-md border bg-card shadow-lg">
        {dirty && onUndo && (
          <button
            type="button"
            aria-label="Undo"
            title="Undo changes"
            className={`${square} border-r text-foreground hover:bg-accent`}
            onClick={onUndo}
            disabled={pending}
          >
            <Undo2 className="size-4" aria-hidden />
          </button>
        )}
        {dirty ? (
          <button
            type="button"
            aria-label="Save"
            title="Save changes"
            className={`${square} bg-teal-700 text-white hover:bg-teal-800`}
            disabled={disabled || pending}
            onClick={onSave}
          >
            {pending ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Save className="size-4" aria-hidden />
            )}
          </button>
        ) : (
          <span className={`${square} bg-teal-700 text-white`} aria-hidden>
            {pending ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
          </span>
        )}
      </div>
      {dirty ? (
        <span className="sr-only">Unsaved changes</span>
      ) : (
        <span role="status" className="sr-only">
          {pending ? 'Saving…' : 'Saved'}
        </span>
      )}
      {note && (
        <div className="rounded-md border bg-card p-1.5 text-right text-xs shadow-lg">{note}</div>
      )}
    </div>
  );
}

/**
 * Where the page's content ends (its right edge less its own padding) plus a small gap, so the
 * control sits against the content and not at the window's edge. Null until measured. It never
 * goes past the window, and the strip `html[data-save-bar] main` keeps free holds it.
 */
function useContentEdge(): number | null {
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const main = document.querySelector('main');
    const root = main?.firstElementChild;
    if (!main || !(root instanceof HTMLElement)) return;
    const measure = () => {
      const box = root.getBoundingClientRect();
      const padding = parseFloat(getComputedStyle(root).paddingRight) || 0;
      const room = main.getBoundingClientRect().right - 52; // a button is 36 px, plus margins
      setLeft(Math.round(Math.min(box.right - padding + 8, room)));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(root);
    observer?.observe(main);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  return left;
}
