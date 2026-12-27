import type { IdleStatus } from '@supportmain/shared';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, lastServerTouch } from '@/lib/api';

/** What counts as someone using the page. */
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'];
/** Activity is passed on to the server at most this often. */
const PING_EVERY_MS = 60_000;
/** The warning shows this long before the sign-out. */
export const WARN_BEFORE_MS = 60_000;
/** How often the timer looks at the clock. */
const TICK_MS = 5_000;

/** A coming sign-out: when the warning started, and when the sign-out will happen. */
export interface Warning {
  at: number;
  until: number;
}

/**
 * Signs the page out after the person's inactivity limit. The server decides: activity on
 * the page (typing, clicking, scrolling, moving the mouse) is passed on to it at most once a
 * minute, and near the end the page asks how long is left, which picks up activity in other
 * tabs. Returns the warning to show, if any.
 */
export function useIdleTimeout(
  idleMinutes: number,
  onSignedOut: () => void,
): { warning: Warning | null; stay: () => void } {
  const [warning, setWarning] = useState<Warning | null>(null);
  const signedOut = useRef(onSignedOut);
  useEffect(() => {
    signedOut.current = onSignedOut;
  });
  const pinging = useRef(false);

  const ping = () => {
    if (pinging.current) return;
    pinging.current = true;
    api<void>('/auth/activity', { method: 'POST' })
      .then(() => setWarning(null))
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) signedOut.current();
      })
      .finally(() => {
        pinging.current = false;
      });
  };

  useEffect(() => {
    const idleMs = idleMinutes * 60_000;
    let lastActivity = 0;
    let serverDeadline = 0;
    let lastCheck = 0;
    let checking = false;
    const onActivity = () => {
      lastActivity = Date.now();
    };
    const tick = () => {
      const now = Date.now();
      const touched = lastServerTouch();
      if (lastActivity > touched && now - touched >= PING_EVERY_MS) {
        ping();
        return;
      }
      const deadline = Math.max(touched + idleMs, serverDeadline);
      if (now < deadline - WARN_BEFORE_MS) {
        setWarning(null);
        return;
      }
      if (checking || now - lastCheck < TICK_MS * 2 - 500) return;
      checking = true;
      lastCheck = now;
      api<IdleStatus>('/auth/idle')
        .then(({ secondsLeft }) => {
          const at = Date.now();
          serverDeadline = at + secondsLeft * 1000;
          setWarning(secondsLeft * 1000 <= WARN_BEFORE_MS ? { at, until: serverDeadline } : null);
        })
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 401) signedOut.current();
        })
        .finally(() => {
          checking = false;
        });
    };
    for (const name of ACTIVITY_EVENTS) {
      window.addEventListener(name, onActivity, { passive: true, capture: true });
    }
    document.addEventListener('visibilitychange', tick);
    const timer = window.setInterval(tick, TICK_MS);
    return () => {
      for (const name of ACTIVITY_EVENTS) {
        window.removeEventListener(name, onActivity, { capture: true });
      }
      document.removeEventListener('visibilitychange', tick);
      window.clearInterval(timer);
    };
  }, [idleMinutes]);

  return { warning, stay: ping };
}
