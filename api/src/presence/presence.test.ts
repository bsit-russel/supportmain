import { describe, expect, it } from 'vitest';
import { effectiveStatus, type PresenceInputs } from './presence';

const now = new Date('2026-12-24T10:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const base: PresenceInputs = {
  now,
  chosen: null,
  until: null,
  deviceSeenAt: null,
  deviceIdle: false,
  webActiveAt: null,
};

describe('effectiveStatus', () => {
  it('is Offline with no desktop app and no browser activity', () => {
    expect(effectiveStatus(base)).toBe('offline');
  });

  it('is Online while the desktop app checks in, Away when the computer is idle', () => {
    expect(effectiveStatus({ ...base, deviceSeenAt: ago(10_000) })).toBe('online');
    expect(effectiveStatus({ ...base, deviceSeenAt: ago(10_000), deviceIdle: true })).toBe('away');
  });

  it('is not Away while the person is using a browser on another computer', () => {
    expect(
      effectiveStatus({
        ...base,
        deviceSeenAt: ago(10_000),
        deviceIdle: true,
        webActiveAt: ago(30_000),
      }),
    ).toBe('online');
  });

  it('does not count browsing done before the computer went idle', () => {
    const idleInputs = {
      ...base,
      deviceSeenAt: ago(10_000),
      deviceIdle: true,
      deviceIdleSince: ago(60_000),
    };
    expect(effectiveStatus({ ...idleInputs, webActiveAt: ago(90_000) })).toBe('away');
    expect(effectiveStatus({ ...idleInputs, webActiveAt: ago(20_000) })).toBe('online');
  });

  it('ends a timed Away or Do not disturb by itself', () => {
    const timed = { ...base, chosen: 'dnd' as const, webActiveAt: ago(1000) };
    expect(effectiveStatus({ ...timed, until: new Date(now.getTime() + 60_000) })).toBe('dnd');
    expect(effectiveStatus({ ...timed, until: ago(1000) })).toBe('online');
  });

  it('treats a silent desktop app as closed', () => {
    expect(effectiveStatus({ ...base, deviceSeenAt: ago(60_000), deviceIdle: true })).toBe(
      'offline',
    );
  });

  it('is Online for five minutes after the last browser activity', () => {
    expect(effectiveStatus({ ...base, webActiveAt: ago(4 * 60_000) })).toBe('online');
    expect(effectiveStatus({ ...base, webActiveAt: ago(6 * 60_000) })).toBe('offline');
  });

  it('lets a hand-picked status win, even when nothing else is active', () => {
    expect(effectiveStatus({ ...base, chosen: 'dnd' })).toBe('dnd');
    expect(effectiveStatus({ ...base, chosen: 'away', deviceSeenAt: ago(1000) })).toBe('away');
  });

  it('ends Lunch by itself', () => {
    const lunch = { ...base, chosen: 'lunch' as const, webActiveAt: ago(1000) };
    expect(effectiveStatus({ ...lunch, until: new Date(now.getTime() + 60_000) })).toBe('lunch');
    expect(effectiveStatus({ ...lunch, until: ago(1000) })).toBe('online');
    expect(effectiveStatus({ ...lunch, until: null })).toBe('online');
  });
});
