import type { AccessSummary } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { subMenuFor } from './sub-menu';

const access = (over: Partial<AccessSummary>): AccessSummary => ({
  globalAdmin: false,
  nodes: {},
  ...over,
});

describe('subMenuFor', () => {
  it('gives the Accessibility item its icon', () => {
    const menu = subMenuFor('/settings', access({}));
    expect(menu?.items[0]).toMatchObject({ label: 'Accessibility', icon: 'accessibility' });
  });

  it('shows Agreements only to groups ticked for Finance, and the SLA report to reporters', () => {
    const labels = (a: AccessSummary) => subMenuFor('/timekeeping', a)?.items.map((i) => i.label);
    expect(labels(access({}))).toEqual(['Timesheet', 'Overtime']);
    expect(labels(access({ financeView: true }))).toEqual(['Timesheet', 'Overtime', 'Agreements']);
    expect(labels(access({ globalAdmin: true, financeView: true }))).toEqual([
      'Timesheet',
      'Overtime',
      'Time report',
      'SLA report',
      'Agreements',
    ]);
    expect(
      subMenuFor('/timekeeping', access({ globalAdmin: true, financeView: true }))?.items.at(-1)
        ?.path,
    ).toBe('/timekeeping/agreements');
  });
});
