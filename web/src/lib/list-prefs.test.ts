import { describe, expect, it } from 'vitest';
import { MAX_COLUMNS, moveColumn, toggleColumn, COLUMNS } from './list-prefs';

describe('table columns', () => {
  it('adds at the end and removes', () => {
    expect(toggleColumn(['status'], 'team')).toEqual(['status', 'team']);
    expect(toggleColumn(['status', 'team'], 'status')).toEqual(['team']);
  });
  it('stops at 15 columns', () => {
    const full = COLUMNS.slice(0, MAX_COLUMNS);
    expect(toggleColumn(full, COLUMNS[MAX_COLUMNS]!)).toEqual(full);
  });
  it('never hides Ticket, Contact or Subject', () => {
    const cols = ['reference', 'contact', 'subject', 'status'] as const;
    for (const c of ['reference', 'contact', 'subject'] as const) {
      expect(toggleColumn([...cols], c)).toEqual([...cols]);
    }
  });
  it('moves a column along and stops at the ends', () => {
    expect(moveColumn(['status', 'team', 'due'], 'team', -1)).toEqual(['team', 'status', 'due']);
    expect(moveColumn(['status', 'team'], 'status', -1)).toEqual(['status', 'team']);
    expect(moveColumn(['status', 'team'], 'team', 1)).toEqual(['status', 'team']);
  });
});
