import { describe, expect, it } from 'vitest';
import { isDrag } from './drag-pan';

describe('isDrag', () => {
  it('treats a tiny movement as a click', () => {
    expect(isDrag(2, 2)).toBe(false);
    expect(isDrag(0, 5)).toBe(false);
  });
  it('treats a longer movement as a drag, in any direction', () => {
    expect(isDrag(6, 0)).toBe(true);
    expect(isDrag(-4, 5)).toBe(true);
    expect(isDrag(0, -20)).toBe(true);
  });
});
