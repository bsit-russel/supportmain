import type { VisibilityGroup } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import {
  Access,
  defaultRules,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  type Grant,
  type TreeNode,
} from './permissions';

// A four-level tree: Support > Service Desk > Tier 1 > Night shift, plus a sibling branch.
//
//   support            projects
//   ├─ desk            └─ onboarding
//   │  └─ tier1
//   │     └─ night
//   └─ field
const TREE: TreeNode[] = [
  { id: 'support', parentId: null },
  { id: 'desk', parentId: 'support' },
  { id: 'tier1', parentId: 'desk' },
  { id: 'night', parentId: 'tier1' },
  { id: 'field', parentId: 'support' },
  { id: 'projects', parentId: null },
  { id: 'onboarding', parentId: 'projects' },
];

const access = (grants: Grant[], memberOf: string[] = []) => new Access(TREE, grants, memberOf);

describe('permissions', () => {
  it('lets a super admin do everything, everywhere, including organisation settings', () => {
    const admin = access([{ role: 'global_admin', nodeId: null }]);
    expect(admin.can('organisation.configure')).toBe(true);
    for (const node of TREE) {
      for (const p of PERMISSIONS) expect(admin.can(p, node.id)).toBe(true);
    }
  });

  it('lets C-level manage everything except the organisation settings', () => {
    const boss = access([{ role: 'c_level', nodeId: null }]);
    expect(boss.cLevel).toBe(true);
    expect(boss.organisationWide).toBe(true);
    expect(boss.can('organisation.configure')).toBe(false);
    // Without a node: adding top-level divisions and choosing their executives.
    expect(boss.can('tree.manage')).toBe(true);
    for (const node of TREE) {
      for (const p of PERMISSIONS) {
        expect(boss.can(p, node.id)).toBe(p !== 'organisation.configure');
      }
    }
  });

  it('lets an executive manage only the branch below their division', () => {
    const exec = access([{ role: 'executive', nodeId: 'support' }]);
    for (const node of ['support', 'desk', 'tier1', 'night', 'field']) {
      expect(exec.can('tree.manage', node)).toBe(true);
      expect(exec.can('people.manage', node)).toBe(true);
    }
    expect(exec.can('tree.manage', 'projects')).toBe(false);
    expect(exec.can('tree.manage')).toBe(false);
    expect(exec.organisationWide).toBe(false);
  });

  it('passes a lead grant down to every level below, however deep', () => {
    const lead = access([{ role: 'lead', nodeId: 'support' }]);
    for (const node of ['support', 'desk', 'tier1', 'night', 'field']) {
      expect(lead.can('people.manage', node)).toBe(true);
      expect(lead.can('tree.manage', node)).toBe(true);
      expect(lead.can('reports.view', node)).toBe(true);
      expect(lead.can('tickets.assign', node)).toBe(true);
    }
  });

  it('never passes a grant upwards or sideways', () => {
    const lead = access([{ role: 'lead', nodeId: 'desk' }]);
    expect(lead.can('people.manage', 'tier1')).toBe(true);
    expect(lead.can('people.manage', 'support')).toBe(false);
    expect(lead.can('people.manage', 'field')).toBe(false);
    expect(lead.can('people.manage', 'projects')).toBe(false);
    expect(lead.can('tickets.work', 'onboarding')).toBe(false);
  });

  it('keeps organisation-wide permissions for super admins, even for leads of a root node', () => {
    const lead = access([{ role: 'lead', nodeId: 'support' }]);
    expect(lead.can('organisation.configure')).toBe(false);
    expect(lead.can('organisation.configure', 'support')).toBe(false);
    expect(lead.can('people.manage')).toBe(false);
  });

  it('lets a coordinator assign and work tickets in their branch, but not manage it', () => {
    const coordinator = access([{ role: 'coordinator', nodeId: 'desk' }]);
    expect(coordinator.can('tickets.assign', 'night')).toBe(true);
    expect(coordinator.can('tickets.work', 'desk')).toBe(true);
    expect(coordinator.can('people.manage', 'desk')).toBe(false);
    expect(coordinator.can('tree.manage', 'desk')).toBe(false);
    expect(coordinator.can('reports.view', 'desk')).toBe(false);
    expect(coordinator.can('tickets.assign', 'field')).toBe(false);
  });

  it('lets a team lead run the work of their own team, but not a sibling team or people', () => {
    const teamLead = access([{ role: 'team_lead', nodeId: 'desk' }]);
    expect(teamLead.can('tickets.assign', 'desk')).toBe(true);
    expect(teamLead.can('tickets.work', 'tier1')).toBe(true);
    expect(teamLead.can('reports.view', 'desk')).toBe(true);
    expect(teamLead.can('tickets.assign', 'field')).toBe(false);
    expect(teamLead.can('reports.view', 'support')).toBe(false);
    expect(teamLead.can('people.manage', 'desk')).toBe(false);
    expect(teamLead.can('tree.manage', 'desk')).toBe(false);
  });

  it('lets a manager of the department and a coordinator there run both teams', () => {
    const manager = access([{ role: 'lead', nodeId: 'support' }]);
    const coordinator = access([{ role: 'coordinator', nodeId: 'support' }]);
    for (const team of ['desk', 'field']) {
      expect(manager.can('tickets.assign', team)).toBe(true);
      expect(coordinator.can('tickets.assign', team)).toBe(true);
    }
  });

  it('lets members work only the nodes they belong to, not the ones below', () => {
    const agent = access([], ['desk']);
    expect(agent.can('tickets.work', 'desk')).toBe(true);
    expect(agent.can('tickets.work', 'tier1')).toBe(false);
    expect(agent.can('tickets.assign', 'desk')).toBe(false);
    expect(agent.can('tickets.work', 'support')).toBe(false);
  });

  it('adds up grants and memberships in different branches', () => {
    const person = access([{ role: 'lead', nodeId: 'projects' }], ['night']);
    expect(person.can('people.manage', 'onboarding')).toBe(true);
    expect(person.can('tickets.work', 'night')).toBe(true);
    expect(person.can('tickets.assign', 'night')).toBe(false);
    expect(person.nodesWhere('people.manage').sort()).toEqual(['onboarding', 'projects']);
  });

  it('gives nothing to someone with no grants or memberships', () => {
    const nobody = access([]);
    expect(nobody.summary()).toEqual({
      globalAdmin: false,
      cLevel: false,
      coordinator: false,
      projects: false,
      markSpam: false,
      financeView: false,
      financeEdit: false,
      manageCustomers: false,
      teamAccess: { open: [], edit: [] },
      kinds: { open: ['service', 'project'], edit: ['service', 'project'] },
      nodes: {},
    });
    expect(nobody.can('tickets.work', 'desk')).toBe(false);
  });

  it('refuses unknown nodes, even for a super admin', () => {
    expect(access([{ role: 'global_admin', nodeId: null }]).can('tickets.work', 'nope')).toBe(
      false,
    );
  });

  it('does not loop forever if bad data ever makes the tree circular', () => {
    const loop = new Access(
      [
        { id: 'a', parentId: 'b' },
        { id: 'b', parentId: 'a' },
      ],
      [{ role: 'lead', nodeId: 'a' }],
      [],
    );
    expect(loop.can('people.manage', 'b')).toBe(true);
  });

  it('summarises permissions per node in a fixed order', () => {
    expect(access([{ role: 'coordinator', nodeId: 'tier1' }], ['tier1']).summary()).toEqual({
      globalAdmin: false,
      cLevel: false,
      coordinator: true,
      projects: true,
      markSpam: true,
      financeView: false,
      financeEdit: false,
      manageCustomers: true,
      teamAccess: { open: [], edit: [] },
      kinds: { open: ['service', 'project'], edit: ['service', 'project'] },
      nodes: {
        tier1: ['tickets.assign', 'tickets.work', 'responses.manage'],
        night: ['tickets.assign', 'tickets.work', 'responses.manage'],
      },
    });
  });

  it('lets coordinators and managers mark spam by default, and follows the admin’s choice', () => {
    const marks = (role: Grant['role'], groups?: VisibilityGroup[]) =>
      new Access(TREE, [{ role, nodeId: role === 'global_admin' ? null : 'desk' }], [], {
        spamGroups: groups,
      }).markSpam;
    expect(marks('coordinator')).toBe(true);
    expect(marks('lead')).toBe(true);
    expect(marks('global_admin')).toBe(true);
    expect(marks('team_lead')).toBe(false);
    expect(access([], ['desk']).markSpam).toBe(false);
    expect(marks('team_lead', ['team_lead'])).toBe(true);
    expect(marks('coordinator', [])).toBe(false);
    // Super admins always may.
    expect(marks('global_admin', [])).toBe(true);
  });
});

describe('customers.manage', () => {
  it('is held by admins, C-level, executives, managers and coordinators, not team leads or members', () => {
    const can = (grants: Grant[], members: string[] = []) =>
      access(grants, members).can('customers.manage', 'desk');
    expect(can([{ role: 'global_admin', nodeId: null }])).toBe(true);
    expect(can([{ role: 'c_level', nodeId: null }])).toBe(true);
    expect(can([{ role: 'executive', nodeId: 'support' }])).toBe(true);
    expect(can([{ role: 'lead', nodeId: 'support' }])).toBe(true);
    expect(can([{ role: 'coordinator', nodeId: 'desk' }])).toBe(true);
    expect(can([{ role: 'team_lead', nodeId: 'desk' }])).toBe(false);
    expect(can([], ['desk'])).toBe(false);
  });

  it('follows the groups the admin ticks, and never reaches someone with no place', () => {
    const manages = (grants: Grant[], members: string[], customerGroups: VisibilityGroup[]) => {
      const a = new Access(TREE, grants, members, { customerGroups });
      // Every way of asking gives the same answer.
      expect(a.can('customers.manage')).toBe(a.manageCustomers);
      expect(a.summary().manageCustomers).toBe(a.manageCustomers);
      return a.manageCustomers;
    };
    const boss: Grant[] = [{ role: 'c_level', nodeId: null }];
    expect(manages(boss, [], [])).toBe(false);
    expect(manages([{ role: 'lead', nodeId: 'support' }], [], [])).toBe(false);
    expect(manages([{ role: 'global_admin', nodeId: null }], [], [])).toBe(true);
    expect(manages([], ['desk'], ['member'])).toBe(true);
    expect(manages([{ role: 'team_lead', nodeId: 'desk' }], [], ['team_lead'])).toBe(true);
    expect(manages([], [], ['member'])).toBe(false);
  });
});

describe('responses.manage', () => {
  it('is held by managers and up and coordinators', () => {
    for (const role of [
      'global_admin',
      'c_level',
      'executive',
      'lead',
      'team_lead',
      'coordinator',
    ] as const) {
      expect(ROLE_PERMISSIONS[role].includes('responses.manage'), role).toBe(role !== 'team_lead');
    }
    expect(ROLE_PERMISSIONS.member.includes('responses.manage')).toBe(false);
  });
});

describe('the Visibility table', () => {
  const off = { see: false, open: false, edit: false };
  const projectsOffForLeads = () => {
    const rules = defaultRules();
    rules.team_lead.project = off;
    return rules;
  };
  const lead = [{ role: 'team_lead', nodeId: 'desk' } as Grant];

  it('allows everything until it is changed', () => {
    for (const grants of [lead, [{ role: 'lead', nodeId: 'support' } as Grant]]) {
      const who = access(grants);
      expect(who.kindsFor('see')).toEqual(['service', 'project']);
      expect(who.kindsFor('edit')).toEqual(['service', 'project']);
    }
    expect(access([]).kindsFor('see')).toEqual(['service', 'project']);
  });

  it('takes a kind away from one group only', () => {
    const rules = projectsOffForLeads();
    const teamLead = new Access(TREE, lead, [], { rules });
    expect(teamLead.kindsFor('see')).toEqual(['service']);
    expect(teamLead.mayDo('open', 'project')).toBe(false);
    expect(teamLead.mayDo('edit', 'service')).toBe(true);
    const manager = new Access(TREE, [{ role: 'lead', nodeId: 'support' }], [], { rules });
    expect(manager.kindsFor('see')).toEqual(['service', 'project']);
  });

  it('gives someone in several groups the most any of them allows', () => {
    const rules = projectsOffForLeads();
    const both = new Access(TREE, lead, ['desk'], { rules });
    // A team lead who is also a member keeps the member row's projects.
    expect(both.kindsFor('see')).toEqual(['service', 'project']);
    const worker = new Access(TREE, lead, [], { rules, works: { service: null, project: true } });
    expect(worker.groups).toContain('project_work');
    expect(worker.mayDo('edit', 'project')).toBe(true);
  });

  it('gives a switch that is on only its own row and its own kind', () => {
    const rules = defaultRules();
    rules.member = { service: off, project: off };
    const member = (service: boolean | null, project: boolean | null) =>
      new Access(TREE, [], ['desk'], { rules, works: { service, project } }).kindsFor('edit');
    expect(member(null, null)).toEqual([]);
    expect(member(true, null)).toEqual(['service']);
    expect(member(null, true)).toEqual(['project']);
    expect(member(true, true)).toEqual(['service', 'project']);
    // The Project work row still limits what the switch gives.
    rules.project_work.project = { see: true, open: true, edit: false };
    expect(member(true, true)).toEqual(['service']);
  });

  it('takes a kind away where the switch is off, but never from C-level or super admins', () => {
    const works = { service: true, project: false };
    const member = new Access(TREE, [], ['desk'], { works });
    expect(member.kindsFor('see')).toEqual(['service']);
    const manager = new Access(TREE, [{ role: 'lead', nodeId: 'support' }], [], { works });
    expect(manager.mayDo('edit', 'project')).toBe(false);
    for (const role of ['global_admin', 'c_level'] as const) {
      const top = new Access(TREE, [{ role, nodeId: null }], [], { works });
      expect(top.kindsFor('edit'), role).toEqual(['service', 'project']);
    }
  });

  it('adds another group’s tickets, and those of the groups below it, in steps', () => {
    const rules = defaultRules();
    rules.member = { service: off, project: off };
    const a = new Access(TREE, [], ['onboarding'], {
      rules,
      extraAccess: [
        { targetId: 'tier1', open: true, edit: true },
        { targetId: 'field', open: true, edit: false },
        { targetId: 'projects', open: false, edit: false },
      ],
    });
    expect([...a.extraTeams('edit')].sort()).toEqual(['night', 'tier1']);
    expect([...a.extraTeams('open')].sort()).toEqual(['field', 'night', 'tier1']);
    expect([...a.extraTeams('see')].sort()).toEqual([
      'field',
      'night',
      'onboarding',
      'projects',
      'tier1',
    ]);
    // Only for those teams' tickets, never for the kind in general or for tickets with no team.
    expect(a.mayDo('open', 'service')).toBe(false);
    expect(a.mayDoIn('open', 'project', 'field')).toBe(true);
    expect(a.mayDoIn('edit', 'project', 'field')).toBe(false);
    expect(a.mayDoIn('open', 'service', 'support')).toBe(false);
    expect(a.mayDoIn('open', 'service', null)).toBe(false);
    // It is about tickets only: no permission comes with it.
    expect(a.can('tickets.work', 'tier1')).toBe(false);
    expect(a.can('tickets.assign', 'tier1')).toBe(false);
  });

  it('keeps all of it for a super admin, whatever the table says', () => {
    const rules = defaultRules();
    for (const g of Object.keys(rules) as (keyof typeof rules)[]) {
      rules[g] = { service: off, project: off };
    }
    const admin = new Access(TREE, [{ role: 'global_admin', nodeId: null }], [], { rules });
    expect(admin.kindsFor('edit')).toEqual(['service', 'project']);
    const boss = new Access(TREE, [{ role: 'c_level', nodeId: null }], [], { rules });
    expect(boss.kindsFor('see')).toEqual([]);
  });

  it('lists what the person may open and change in the summary', () => {
    const teamLead = new Access(TREE, lead, [], { rules: projectsOffForLeads() });
    expect(teamLead.summary().kinds).toEqual({ open: ['service'], edit: ['service'] });
  });

  it('gives Finance to managers and above by default, and follows the admin’s choice', () => {
    const can = (
      role: Grant['role'],
      options: {
        financeViewGroups?: VisibilityGroup[];
        financeEditGroups?: VisibilityGroup[];
      } = {},
    ) => {
      const a = new Access(
        TREE,
        [{ role, nodeId: role === 'global_admin' ? null : 'desk' }],
        [],
        options,
      );
      return [a.financeView, a.financeEdit];
    };
    expect(can('global_admin')).toEqual([true, true]);
    expect(can('c_level')).toEqual([true, true]);
    expect(can('executive')).toEqual([true, true]);
    expect(can('lead')).toEqual([true, true]);
    // Coordinators, team leads and members don't, even though they may manage customers.
    expect(can('coordinator')).toEqual([false, false]);
    expect(can('team_lead')).toEqual([false, false]);
    expect(access([], ['desk']).financeView).toBe(false);
    // Ticked groups: see without change, and change always sees.
    expect(
      can('coordinator', { financeViewGroups: ['coordinator'], financeEditGroups: [] }),
    ).toEqual([true, false]);
    expect(can('team_lead', { financeViewGroups: [], financeEditGroups: ['team_lead'] })).toEqual([
      true,
      true,
    ]);
    expect(can('lead', { financeViewGroups: [], financeEditGroups: [] })).toEqual([false, false]);
    // Super admins always may.
    expect(can('global_admin', { financeViewGroups: [], financeEditGroups: [] })).toEqual([
      true,
      true,
    ]);
    // Project work isn't a group that can hold it.
    const projects = new Access(TREE, [], ['desk'], {
      works: { service: true, project: true },
      financeViewGroups: ['project_work'],
    });
    expect(projects.financeView).toBe(false);
  });
});
