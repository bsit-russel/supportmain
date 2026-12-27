import { describe, expect, it } from 'vitest';
import type { HealthResponse } from './index';

describe('shared types', () => {
  it('describes a health response', () => {
    const h: HealthResponse = { status: 'ok' };
    expect(h.status).toBe('ok');
  });
});
