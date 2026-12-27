import { describe, expect, it } from 'vitest';
import { teamLabels } from './tickets';

describe('teamLabels', () => {
  it('shows one level up, so a Tier 2 in Support and one in NOC differ', () => {
    const labels = teamLabels([
      { id: 's', parentId: null, kind: 'department', name: 'Support' },
      { id: 'n', parentId: null, kind: 'department', name: 'NOC' },
      { id: 'h', parentId: 's', kind: 'team', name: 'Helpdesk' },
      { id: 's2', parentId: 's', kind: 'team', name: 'Tier 2' },
      { id: 'n2', parentId: 'n', kind: 'team', name: 'Tier 2' },
    ]);
    expect(labels.get('s2')).toBe('Support › Tier 2');
    expect(labels.get('n2')).toBe('NOC › Tier 2');
    expect(labels.get('h')).toBe('Support › Helpdesk');
    expect(labels.get('s')).toBe('Support');
  });
});
