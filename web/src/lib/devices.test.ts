import { describe, expect, it } from 'vitest';
import { describeDevice, timeAgo } from './devices';

describe('describeDevice', () => {
  it('names common browsers and systems', () => {
    expect(
      describeDevice(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
      ),
    ).toBe('Edge on Windows');
    expect(
      describeDevice(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iPhone');
    expect(
      describeDevice('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'),
    ).toBe('Firefox on Linux');
    expect(describeDevice('curl/8.5')).toBe('Unknown device');
    expect(describeDevice(null)).toBe('Unknown device');
  });
});

describe('timeAgo', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  it('says how long ago, in plain words', () => {
    expect(timeAgo('2026-12-10T11:59:30Z', now)).toBe('just now');
    expect(timeAgo('2026-12-10T11:55:00Z', now)).toBe('5 minutes ago');
    expect(timeAgo('2026-12-10T09:00:00Z', now)).toBe('3 hours ago');
    expect(timeAgo('2026-12-09T12:00:00Z', now)).toBe('yesterday');
  });
});
