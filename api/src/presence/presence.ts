import type { PresenceStatus } from '@supportmain/shared';

/** A desktop app that has not checked in for this long counts as closed. */
export const DEVICE_ONLINE_MS = 45_000;
/** An app heard from this recently will show a card itself (it checks in every 10 seconds). */
export const DEVICE_WATCHING_MS = 25_000;
/** Someone using SupportMain in the browser counts as online for this long after their last click. */
export const WEB_ONLINE_MS = 5 * 60_000;

export interface PresenceInputs {
  now: Date;
  /** What the person picked by hand, if anything. */
  chosen: 'away' | 'lunch' | 'dnd' | null;
  /** When a chosen Lunch ends. */
  until: Date | null;
  /** Latest check-in of any of their paired desktop apps, and whether that app said idle. */
  deviceSeenAt: Date | null;
  deviceIdle: boolean;
  /** When the idle stretch began, if the computer is idle. */
  deviceIdleSince?: Date | null;
  /** Last time they did something in SupportMain in a browser. */
  webActiveAt: Date | null;
}

/** True when a hand-picked status is still in force (Lunch stops by itself). */
export function chosenStillApplies(i: Pick<PresenceInputs, 'chosen' | 'until' | 'now'>): boolean {
  if (!i.chosen) return false;
  // Lunch always ends; Away and Do not disturb end only when they were picked for a set time.
  if (i.chosen === 'lunch') return i.until !== null && i.until.getTime() > i.now.getTime();
  return i.until === null || i.until.getTime() > i.now.getTime();
}

/**
 * The one rule for what colleagues see. A hand-picked status wins; otherwise Online while the
 * desktop app is checking in (Away when the computer is idle) or SupportMain is in use in a
 * browser, and Offline when neither.
 */
export function effectiveStatus(i: PresenceInputs): PresenceStatus {
  if (chosenStillApplies(i)) return i.chosen!;
  const now = i.now.getTime();
  const deviceHere = !!i.deviceSeenAt && now - i.deviceSeenAt.getTime() <= DEVICE_ONLINE_MS;
  if (deviceHere && !i.deviceIdle) return 'online';
  // Using SupportMain in a browser after the computer went idle (so on another computer) beats
  // an idle desktop app; browsing done before the computer went idle does not.
  if (
    i.webActiveAt &&
    now - i.webActiveAt.getTime() <= WEB_ONLINE_MS &&
    (!deviceHere || !i.deviceIdleSince || i.webActiveAt > i.deviceIdleSince)
  ) {
    return 'online';
  }
  return deviceHere ? 'away' : 'offline';
}
