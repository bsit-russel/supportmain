import { describe, expect, it } from 'vitest';
import { ActiveTimer, Heartbeat, IDLE_LIMIT_MS, LONG_GAP_MS } from './active-timer';

const min = (n: number) => n * 60_000;

describe('the active timer', () => {
  it('counts from when the ticket is opened, including quiet reading', () => {
    const t = new ActiveTimer(0);
    expect(t.elapsed(min(3))).toBe(min(3));
    t.activity(min(4));
    expect(t.elapsed(min(4))).toBe(min(4));
  });

  it('stops counting after 5 minutes of silence, and does not count those 5 minutes', () => {
    const t = new ActiveTimer(0);
    t.activity(min(2));
    expect(t.elapsed(min(2) + IDLE_LIMIT_MS - 1000)).toBe(min(2) + IDLE_LIMIT_MS - 1000);
    expect(t.elapsed(min(30))).toBe(min(2));
    expect(t.running(min(30))).toBe(false);
  });

  it('carries on from where it paused when they come back', () => {
    const t = new ActiveTimer(0);
    t.activity(min(2));
    t.activity(min(60)); // back after an hour: the gap is not counted
    expect(t.elapsed(min(60))).toBe(min(2));
    expect(t.elapsed(min(62))).toBe(min(4));
    expect(t.running(min(62))).toBe(true);
  });

  it('pauses while the page is hidden or the screen is locked', () => {
    const t = new ActiveTimer(0);
    t.visibility(false, min(1));
    expect(t.elapsed(min(3))).toBe(min(1));
    t.visibility(true, min(20));
    expect(t.elapsed(min(21))).toBe(min(2));
  });

  it('resets after the time is logged and can restore a saved count', () => {
    const t = new ActiveTimer(0, min(7));
    expect(t.elapsed(0)).toBe(min(7));
    t.reset(min(10));
    expect(t.elapsed(min(10))).toBe(0);
  });
});

describe('the heartbeat', () => {
  it('stays quiet while the page keeps beating, even when it is throttled', () => {
    const h = new Heartbeat(0);
    for (let t = 5_000; t <= min(10); t += 5_000) expect(h.beat(t)).toBe(false);
    // A background tab beats about once a minute.
    expect(h.beat(min(10) + min(1))).toBe(false);
  });

  it('notices a long gap such as a night with the computer off, once', () => {
    const h = new Heartbeat(0);
    expect(h.beat(LONG_GAP_MS)).toBe(true);
    expect(h.beat(LONG_GAP_MS + 5_000)).toBe(false);
  });

  it('treats the clock going well backwards as a gap, but not a small correction', () => {
    const h = new Heartbeat(min(100));
    expect(h.beat(min(100) - 500)).toBe(false);
    expect(h.beat(min(50))).toBe(true);
  });
});
