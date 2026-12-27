import { useEffect, useState } from 'react';

/**
 * Unsaved changes: while something on the page has changes waiting
 * (a floating Save bar, or a draft with its own Save button), moving to another page, another
 * Admin tab or back with the browser's Back button asks "Are you sure?" first (`UnsavedDialog`),
 * and closing or reloading the tab gets the browser's own warning.
 */
const holders = new Set<symbol>();
let asking: ((go: () => void) => void) | null = null;
/** Set while the app itself announces a move, so the Back-button check leaves it alone. */
let internal = false;
/** Where the person is now, so a blocked Back can put the address back. */
let here = window.location.href;

// Keep `here` right whatever changes the address (the app's own history calls included).
for (const name of ['pushState', 'replaceState'] as const) {
  const original = window.history[name].bind(window.history);
  window.history[name] = (...args: Parameters<History['pushState']>) => {
    original(...args);
    here = window.location.href;
  };
}

const beforeUnload = (e: BeforeUnloadEvent) => {
  e.preventDefault();
};

/** Marks this component as holding unsaved changes while `dirty` is true. */
export function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const me = Symbol('unsaved');
    holders.add(me);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      holders.delete(me);
      if (holders.size === 0) window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [dirty]);
}

/** Runs `go` now, or after the person confirms when there are unsaved changes. */
export function leaveIfSure(go: () => void) {
  if (holders.size === 0 || !asking) return go();
  asking(go);
}

/** Tells the app a move happened (the app's own pushState/replaceState, which fire no event). */
export function announceMove(change: () => void) {
  change();
  here = window.location.href;
  internal = true;
  try {
    window.dispatchEvent(new PopStateEvent('popstate'));
  } finally {
    internal = false;
  }
}

// The browser's Back and Forward buttons. This listener is added when the module loads, before
// any component's, so it can stop the page from changing under unsaved work: the address is put
// back and the person is asked; "Leave without saving" then goes back for real.
window.addEventListener('popstate', (e) => {
  if (internal) return;
  if (holders.size === 0 || !asking) {
    here = window.location.href;
    return;
  }
  e.stopImmediatePropagation();
  const target = window.location.href;
  window.history.pushState(null, '', here);
  // "Leave without saving": go where the button was heading (as a new step, so Back and Forward
  // both land in the right place).
  asking(() =>
    announceMove(() => {
      window.history.pushState(null, '', target);
    }),
  );
});

/** The pending move, for the dialog. */
export function usePendingLeave(): [(() => void) | null, () => void] {
  const [pending, setPending] = useState<(() => void) | null>(null);
  useEffect(() => {
    asking = (go) => setPending(() => go);
    return () => {
      asking = null;
    };
  }, []);
  return [pending, () => setPending(null)];
}
