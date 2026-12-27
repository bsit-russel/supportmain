import { describe, expect, it } from 'vitest';
import { newestServerTag } from './release-source';

describe('newestServerTag', () => {
  it('ignores the desktop app releases published in the same repository', () => {
    expect(
      newestServerTag([
        { tag_name: 'desktop-v9.0.0' },
        { tag_name: 'desktop-latest' },
        { tag_name: 'v0.1.1' },
        { tag_name: 'v0.1.0' },
      ]),
    ).toBe('v0.1.1');
  });

  it('takes the highest version whatever the order, and skips drafts and pre-releases', () => {
    expect(
      newestServerTag([
        { tag_name: 'v0.2.0', prerelease: true },
        { tag_name: 'v0.3.0', draft: true },
        { tag_name: 'v0.1.9' },
        { tag_name: 'v0.1.10' },
      ]),
    ).toBe('v0.1.10');
  });

  it('answers null when there is no server release', () => {
    expect(newestServerTag([{ tag_name: 'desktop-v0.1.0' }])).toBeNull();
    expect(newestServerTag({})).toBeNull();
    expect(newestServerTag([null, { tag_name: 5 }])).toBeNull();
  });
});
