import { describe, expect, it } from 'vitest';
import { referenceLabel } from './reference';

describe('referenceLabel', () => {
  it('shows tickets and tasks with a word and a #', () => {
    expect(referenceLabel('261210-0002')).toBe('Ticket #261210-0002');
    expect(referenceLabel('K-261210-0001')).toBe('Task #261210-0001');
  });
});
