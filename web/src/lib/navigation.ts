import { useEffect, useState } from 'react';
import { announceMove, leaveIfSure } from '@/lib/unsaved';

/** Moves to another page of the app without reloading it. */
export function navigate(path: string) {
  leaveIfSure(() =>
    announceMove(() => {
      window.history.pushState(null, '', path);
    }),
  );
}

/** Moves to another page without adding a history step, so Back doesn't land on the old address. */
export function replacePath(path: string) {
  leaveIfSure(() =>
    announceMove(() => {
      window.history.replaceState(null, '', path);
    }),
  );
}

/** The current path, kept up to date as the person moves around. */
export function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const update = () => setPath(window.location.pathname);
    window.addEventListener('popstate', update);
    return () => window.removeEventListener('popstate', update);
  }, []);
  return path;
}

/**
 * Double-clicking a row opens it, except on the row's own controls (tick boxes, buttons,
 * drop-downs and links), which keep their own behaviour.
 */
export function openOnDoubleClick(path: string) {
  return (e: { target: EventTarget }) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest?.('input, button, select, textarea, a, [role="menu"]')) return;
    navigate(path);
  };
}
