import { describe, expect, it } from 'vitest';
import {
  BACKGROUND_PRESETS,
  BACKGROUND_SLOTS,
  backgroundProblem,
  DEFAULT_BACKGROUNDS,
  NO_BACKGROUNDS,
  slotMode,
  surfaceColours,
} from './backgrounds';

describe('backgroundProblem', () => {
  it('accepts the built-in colours and every preset', () => {
    for (const slot of BACKGROUND_SLOTS) {
      expect(backgroundProblem(slotMode(slot), DEFAULT_BACKGROUNDS[slot])).toBeNull();
      for (const p of BACKGROUND_PRESETS) {
        const value = p.colours[slot];
        if (value) expect(backgroundProblem(slotMode(slot), value), p.name).toBeNull();
      }
    }
  });

  it('refuses colours that would hide grey text, and things that are not colours', () => {
    expect(backgroundProblem('light', '#808080')).toMatch(/too dark/);
    expect(backgroundProblem('light', '#000000')).toMatch(/too dark/);
    expect(backgroundProblem('dark', '#505050')).toMatch(/too light/);
    expect(backgroundProblem('dark', '#ffffff')).toMatch(/too light/);
    for (const bad of ['red', '#fff', '#12345g', '', 'url(x)']) {
      expect(backgroundProblem('light', bad)).toMatch(/six hex digits/);
    }
  });
});

describe('surfaceColours', () => {
  it('leaves a mode alone when nothing is chosen for it', () => {
    expect(surfaceColours('light', NO_BACKGROUNDS)).toEqual({});
    expect(surfaceColours('dark', { ...NO_BACKGROUNDS, lightPage: '#f0f0ff' })).toEqual({});
  });

  it('works out hovers and light borders that differ from both surfaces', () => {
    const light = surfaceColours('light', { ...NO_BACKGROUNDS, lightPage: '#e9edf4' });
    expect(light.background).toBe('#e9edf4');
    expect(light.card).toBe('#ffffff');
    // Darker than the darker surface, so a hovered row shows on the page too.
    expect(parseInt(light.accent!.slice(1, 3), 16)).toBeLessThan(0xe9);
    expect(light.border).toBeDefined();
    const dark = surfaceColours('dark', { ...NO_BACKGROUNDS, darkPage: '#000000' });
    expect(parseInt(dark.accent!.slice(1, 3), 16)).toBeGreaterThan(0x17);
    expect(dark.border).toBeUndefined();
  });
});
