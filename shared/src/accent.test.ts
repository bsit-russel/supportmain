import { describe, expect, it } from 'vitest';
import {
  ACCENT_PRESETS,
  accentProblem,
  accentScale,
  accentWarning,
  DEFAULT_ACCENT,
} from './accent';

describe('accent colour', () => {
  it('accepts every preset and the default', () => {
    for (const p of ACCENT_PRESETS) expect(accentProblem(p.hex)).toBeNull();
    expect(accentProblem(DEFAULT_ACCENT)).toBeNull();
  });
  it('refuses light colours and malformed values', () => {
    expect(accentProblem('#ffff00')).toMatch(/too light/);
    expect(accentProblem('#ffffff')).toMatch(/too light/);
    expect(accentProblem('#000000')).toMatch(/too dark/);
    expect(accentProblem('#000080')).toMatch(/too dark/);
    expect(accentProblem('teal')).toMatch(/six hex/);
    expect(accentProblem('#12345')).toMatch(/six hex/);
  });
  it('warns near meaningful colours only', () => {
    expect(accentWarning('#b91c1c')).toMatch(/red/);
    expect(accentWarning('#c2410c')).toMatch(/orange/);
    expect(accentWarning('#7e22ce')).toMatch(/purple/);
    expect(accentWarning('#1d4ed8')).toBeNull();
    expect(accentWarning('#475569')).toBeNull();
  });
  it('builds the scale around the accent', () => {
    const s = accentScale('#1d4ed8');
    expect(s['700']).toBe('#1d4ed8');
    expect(Object.keys(s)).toHaveLength(11);
  });
});
