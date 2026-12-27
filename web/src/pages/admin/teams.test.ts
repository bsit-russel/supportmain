import type { PersonView, TreeNodeView } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { orgRows, treeData, type OrgRow } from './teams';

const person = (id: string, status: PersonView['status']) =>
  ({
    id,
    displayName: id,
    status,
    memberOf: ['team'],
    roles: [{ role: 'team_lead', nodeId: 'team' }],
  }) as unknown as PersonView;

describe('treeData', () => {
  it('leaves disabled and deleted accounts out of teams, roles and counts', () => {
    const nodes = [{ id: 'team', parentId: null, name: 'Service desk' }] as TreeNodeView[];
    const data = treeData(nodes, [
      person('active', 'active'),
      person('locked', 'locked'),
      person('disabled', 'disabled'),
      person('deleted', 'deleted'),
    ]);
    expect(data.members('team').map((p) => p.id)).toEqual(['active', 'locked']);
    expect(data.holders('team', 'team_lead').map((p) => p.id)).toEqual(['active', 'locked']);
    expect(data.people.map((p) => p.id)).toEqual(['active', 'locked']);
  });

  it('lists only the placements that sit outside a node, above it or below it', () => {
    const nodes = [
      { id: 'support', parentId: null, kind: 'department', name: 'Support' },
      { id: 'desk', parentId: 'support', kind: 'team', name: 'Service Desk' },
      { id: 'field', parentId: 'support', kind: 'team', name: 'Field' },
      { id: 'projects', parentId: null, kind: 'department', name: 'Projects' },
    ] as TreeNodeView[];
    const lerato = {
      ...person('lerato', 'active'),
      memberOf: ['desk'],
      roles: [
        { role: 'lead', nodeId: 'support' },
        { role: 'coordinator', nodeId: 'projects' },
      ],
    } as PersonView;
    const data = treeData(nodes, [lerato]);
    expect(data.outside(lerato, 'desk')).toEqual([{ nodeId: 'projects', role: 'coordinator' }]);
    expect(data.outside(lerato, 'support')).toEqual([{ nodeId: 'projects', role: 'coordinator' }]);
    expect(data.outside(lerato, 'field')).toEqual([
      { nodeId: 'desk', role: null },
      { nodeId: 'projects', role: 'coordinator' },
    ]);
  });

  it('lays the structure out as people: C-level, executives, managers, team leads, members', () => {
    const nodes = [
      { id: 'ops', parentId: null, kind: 'division', name: 'Operations' },
      { id: 'support', parentId: 'ops', kind: 'department', name: 'Support' },
      { id: 'desk', parentId: 'support', kind: 'team', name: 'Service Desk' },
    ] as TreeNodeView[];
    const p = (id: string, extra: Partial<PersonView>) =>
      ({ ...person(id, 'active'), memberOf: [], roles: [], ...extra }) as PersonView;
    const data = treeData(nodes, [
      p('Alex', { cLevel: true, jobTitle: 'CEO' }),
      p('Exec A', { roles: [{ role: 'executive', nodeId: 'ops' }] }),
      p('Manager A', { roles: [{ role: 'lead', nodeId: 'support' }] }),
      p('Sipho', { roles: [{ role: 'coordinator', nodeId: 'support' }] }),
      p('Lead A', { roles: [{ role: 'team_lead', nodeId: 'desk' }], jobTitle: 'Desk boss' }),
      p('Member A', { memberOf: ['desk'] }),
    ]);
    const outline = (rows: OrgRow[], depth = 0): string[] =>
      rows.flatMap((r) => [
        `${'  '.repeat(depth)}${r.lines.join(', ') || r.empty} (${r.role})`,
        ...outline(r.children, depth + 1),
      ]);
    expect(outline(orgRows(data))).toEqual([
      'Alex · CEO (C-level)',
      '  Exec A · Executive (Operations)',
      '    Manager A · Manager, Sipho · Coordinator (Support)',
      '      Lead A · Desk boss (Service Desk)',
      '        Member A (Team member)',
    ]);
  });

  it('keeps an empty C-level box for those who may fill it, and leaves it out for others', () => {
    const nodes = [
      { id: 'support', parentId: null, kind: 'department', name: 'Support' },
    ] as TreeNodeView[];
    const data = treeData(nodes, []);
    expect(orgRows(data).map((r) => r.role)).toEqual(['Support']);
    const rows = orgRows(data, true);
    expect(rows.map((r) => r.role)).toEqual(['C-level']);
    expect(rows[0]!.children.map((r) => r.role)).toEqual(['Support']);
  });

  it('lists two or more members in one block, and a single member in their own box', () => {
    const p = (id: string, extra: Partial<PersonView>) =>
      ({
        id,
        displayName: id,
        status: 'active',
        memberOf: [],
        roles: [],
        ...extra,
      }) as unknown as PersonView;
    const nodes = [
      { id: 'desk', parentId: null, kind: 'team', name: 'Service Desk' },
    ] as TreeNodeView[];
    const two = orgRows(
      treeData(nodes, [p('A', { memberOf: ['desk'] }), p('B', { memberOf: ['desk'] })]),
    );
    const members = two[0]!.children;
    expect(members.map((r) => [r.role, r.names])).toEqual([['Team members', ['A', 'B']]]);
    const one = orgRows(treeData(nodes, [p('A', { memberOf: ['desk'] })]));
    expect(one[0]!.children.map((r) => r.role)).toEqual(['Team member']);
  });
});
