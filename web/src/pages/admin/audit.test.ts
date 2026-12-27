import type { AuditEntry } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { groupEntries } from './audit';

const entry = (id: string, at: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({
  id,
  occurredAt: `2026-12-10T${at}Z`,
  action: 'people.viewed',
  actor: { id: 'u1', displayName: 'Alex' },
  realActor: null,
  target: null,
  details: {},
  ipAddress: '192.0.2.10',
  ...extra,
});

describe('groupEntries', () => {
  it('folds repeats by the same person into one line while each comes soon after the last', () => {
    const groups = groupEntries([
      entry('a', '12:30:00'),
      entry('b', '12:25:00'),
      entry('c', '12:16:00'), // 9 minutes before b: still the same run
      entry('d', '12:00:00'), // 16 minutes before c: a new line
    ]);
    expect(groups.map((g) => g.entries.map((e) => e.id))).toEqual([['a', 'b', 'c'], ['d']]);
  });

  it('keeps different actions, people and targets apart', () => {
    const groups = groupEntries([
      entry('a', '12:30:00'),
      entry('b', '12:29:00', { actor: { id: 'u2', displayName: 'Gus' } }),
      entry('c', '12:28:00', { action: 'audit.viewed' }),
      entry('d', '12:27:00'),
      entry('e', '12:26:00', {
        action: 'role.granted',
        target: { type: 'user', id: 'u3', name: 'Lerato' },
      }),
      entry('f', '12:25:00', {
        action: 'role.granted',
        target: { type: 'user', id: 'u4', name: 'Johan' },
      }),
    ]);
    expect(groups).toHaveLength(6);
  });
});
