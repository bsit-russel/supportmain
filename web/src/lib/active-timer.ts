/**
 * Counts the time someone is really working on a ticket:
 * it starts when the ticket is opened, includes reading and thinking, and pauses when there
 * has been no mouse, key or touch activity for 5 minutes or the page is hidden (another tab,
 * a minimised window, a locked screen), then carries on when they are back.
 *
 * Each stretch between two signs of activity counts only if it is shorter than the idle
 * limit, so the 5 minutes of silence before a pause are not counted either.
 */
export const IDLE_LIMIT_MS = 5 * 60 * 1000;

export class ActiveTimer {
  private countedMs: number;
  private last: number;
  private visible = true;

  constructor(now: number, countedMs = 0) {
    this.countedMs = countedMs;
    this.last = now;
  }

  /** A mouse move, key press, scroll or touch. */
  activity(now: number): void {
    if (this.visible) this.settle(now);
    this.last = now;
  }

  /** The page was hidden (false) or shown again (true). */
  visibility(visible: boolean, now: number): void {
    if (visible === this.visible) return;
    if (!visible) this.settle(now);
    this.visible = visible;
    this.last = now;
  }

  /** Active milliseconds so far, counting the running stretch if it is still active. */
  elapsed(now: number): number {
    if (!this.visible) return this.countedMs;
    const gap = now - this.last;
    return this.countedMs + (gap < IDLE_LIMIT_MS ? gap : 0);
  }

  /** Whether the timer is counting right now. */
  running(now: number): boolean {
    return this.visible && now - this.last < IDLE_LIMIT_MS;
  }

  /** Starts again from nothing (after the time is logged). */
  reset(now: number): void {
    this.countedMs = 0;
    this.last = now;
  }

  /** What to keep so a page reload doesn't lose the time. */
  snapshot(now: number): number {
    return this.elapsed(now);
  }

  private settle(now: number): void {
    const gap = now - this.last;
    if (gap < IDLE_LIMIT_MS) this.countedMs += gap;
  }
}

/**
 * A gap this long between two signs of life from the page (it beats every few seconds) means
 * the computer was off, asleep or locked, or the tab was frozen: the page wasn't running at all.
 * The time strip then starts again from the return.
 */
export const LONG_GAP_MS = 30 * 60 * 1000;
/** The clock moving back by less than this is just the computer correcting its time. */
const BACKWARDS_MS = 5 * 60 * 1000;

/** Notices a long gap between beats of the page. */
export class Heartbeat {
  private last: number;

  constructor(now: number) {
    this.last = now;
  }

  /** Records a beat; true if the page was away for a long gap before it. */
  beat(now: number): boolean {
    const away = now - this.last >= LONG_GAP_MS || this.last - now >= BACKWARDS_MS;
    this.last = now;
    return away;
  }
}
