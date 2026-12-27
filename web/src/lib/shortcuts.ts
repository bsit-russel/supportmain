import { useEffect } from 'react';
import { navigate } from '@/lib/navigation';

/** Everything the shortcuts can do. Pages register the ones they own with useShortcut. */
export type ShortcutAction =
  | 'new-ticket'
  | 'search'
  | 'next'
  | 'previous'
  | 'open'
  | 'peek'
  | 'reply'
  | 'note'
  | 'assign'
  | 'back'
  | 'help';

const handlers = new Map<ShortcutAction, () => void>();
let pending: { action: ShortcutAction; at: number } | null = null;

/**
 * Lets a page answer a shortcut while it is shown. A shortcut that was waiting for the
 * page to open (for example "c" from Home) runs as soon as the page registers.
 */
export function useShortcut(action: ShortcutAction, handler: () => void): void {
  useEffect(() => {
    handlers.set(action, handler);
    if (pending?.action === action && Date.now() - pending.at < 2000) {
      pending = null;
      handler();
    }
    return () => {
      if (handlers.get(action) === handler) handlers.delete(action);
    };
  });
}

/** Runs an action on the current page, or opens the page that has it and runs it there. */
export function runShortcut(action: ShortcutAction, opens?: string): void {
  const handler = handlers.get(action);
  if (handler) return handler();
  if (opens) {
    pending = { action, at: Date.now() };
    navigate(opens);
  }
}

/** Where "g" then a letter goes. */
export const GO_TO: Record<string, { path: string; label: string }> = {
  h: { path: '/', label: 'Home' },
  t: { path: '/tickets', label: 'Tickets' },
  k: { path: '/tasks', label: 'Tasks' },
  u: { path: '/tickets?view=unassigned', label: 'Unassigned pool' },
};

/** The list shown by "?". */
export const SHORTCUT_HELP: { keys: string; does: string; where: string }[] = [
  { keys: '? or F1', does: 'Show this list', where: 'Anywhere' },
  { keys: 'g then h', does: 'Go to Home', where: 'Anywhere' },
  { keys: 'g then t', does: 'Go to Tickets', where: 'Anywhere' },
  { keys: 'g then k', does: 'Go to Tasks', where: 'Anywhere' },
  { keys: 'g then u', does: 'Go to the Unassigned pool', where: 'Coordinators' },
  { keys: 'c', does: 'Start a new ticket', where: 'Anywhere' },
  { keys: '/', does: 'Search tickets', where: 'Anywhere' },
  { keys: 'j / k', does: 'Next / previous ticket', where: 'Ticket list' },
  { keys: 'Enter', does: 'Open the highlighted ticket', where: 'Ticket list' },
  { keys: 'Space', does: 'Peek at the highlighted ticket', where: 'Ticket list' },
  { keys: 'r', does: 'Write a public reply', where: 'An open ticket' },
  { keys: 'n', does: 'Write an internal note', where: 'An open ticket' },
  { keys: 'a', does: 'Assign the ticket', where: 'An open ticket' },
  { keys: 'Esc', does: 'Back to the list', where: 'An open ticket' },
];

/** True while the person is typing in a box, or a popup is open: shortcuts then stay quiet. */
function shouldIgnore(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  const el = e.target as HTMLElement | null;
  if (el) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
      return true;
    }
  }
  return false;
}

/**
 * Listens for shortcuts on the whole page. `canAssign` says whether the person can use the
 * pool shortcut. Quiet while typing and while a popup (dialog or menu) is open.
 */
export function useShortcutKeys(canAssign: boolean): void {
  useEffect(() => {
    let goUntil = 0;
    const onKey = (e: KeyboardEvent) => {
      // F1 opens the list too (instead of the browser's own help), even while typing.
      if (e.key === 'F1' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!document.querySelector('[role="dialog"], [role="menu"]')) runShortcut('help');
        return;
      }
      if (shouldIgnore(e)) return;
      const popup = document.querySelector('[role="dialog"], [role="menu"]');
      const key = e.key;
      if (popup) return;
      if (goUntil > Date.now()) {
        goUntil = 0;
        const target = GO_TO[key.toLowerCase()];
        if (target && (key.toLowerCase() !== 'u' || canAssign)) {
          e.preventDefault();
          navigate(target.path);
        }
        return;
      }
      switch (key) {
        case 'g':
          goUntil = Date.now() + 1500;
          return;
        case '?':
          e.preventDefault();
          return runShortcut('help');
        case 'c':
          e.preventDefault();
          return runShortcut('new-ticket', '/tickets');
        case '/':
          e.preventDefault();
          return runShortcut('search', '/tickets');
        case 'j':
          return runShortcut('next');
        case 'k':
          return runShortcut('previous');
        case 'Enter': {
          // On a focused link or button, Enter does that instead.
          const tag = (e.target as HTMLElement | null)?.tagName;
          if (tag === 'A' || tag === 'BUTTON') return;
          return runShortcut('open');
        }
        case ' ': {
          const tag = (e.target as HTMLElement | null)?.tagName;
          if (tag === 'A' || tag === 'BUTTON' || !handlers.has('peek')) return;
          e.preventDefault();
          return runShortcut('peek');
        }
        case 'r':
          e.preventDefault();
          return runShortcut('reply');
        case 'n':
          e.preventDefault();
          return runShortcut('note');
        case 'a':
          e.preventDefault();
          return runShortcut('assign');
        case 'Escape':
          return runShortcut('back');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [canAssign]);
}
