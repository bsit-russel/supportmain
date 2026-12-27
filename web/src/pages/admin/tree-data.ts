import type { NodeKind, NodeRole, PersonView, TreeNodeView } from '@supportmain/shared';
import { ROLE_LABELS } from './shared';

export const ROLES: NodeRole[] = ['executive', 'lead', 'team_lead', 'coordinator'];
/**
 * The roles each kind of node offers: executives sit on
 * divisions, managers and coordinators on departments, team leads on teams. Coordinators work
 * for a department, so a team only offers them once it is big enough.
 */
export const ROLES_BY_KIND: Record<NodeKind, NodeRole[]> = {
  division: ['executive'],
  department: ['lead', 'coordinator'],
  team: ['team_lead', 'coordinator'],
};
export const KIND_LABELS: Record<NodeKind, string> = {
  division: 'Division',
  department: 'Department',
  team: 'Team',
};
/** Long lists of people show this many, with a button for the rest. */
export const SHOW_FIRST = 3;

/**
 * What may sit directly under a parent of this kind (null: the top, below C-level): the fixed
 * order is division, department, team. The same rule as `childKinds`
 * in the shared package, which the API uses; the web app imports only types from there.
 */
export function childKinds(parent: NodeKind | null): NodeKind[] {
  if (parent === null) return ['division'];
  if (parent === 'division') return ['department'];
  if (parent === 'department') return ['team'];
  return [];
}

export interface TreeData {
  nodes: TreeNodeView[];
  people: PersonView[];
  childrenOf: (id: string) => TreeNodeView[];
  holders: (nodeId: string, role: NodeRole) => PersonView[];
  members: (nodeId: string) => PersonView[];
  /** The people in the C-level group, above every division. */
  cLevel: PersonView[];
  /** Whether a person holds no place yet: no team, no role and not C-level. */
  unassigned: (person: PersonView) => boolean;
  /** The department a node belongs to: the nearest department at or above it. */
  departmentOf: (nodeId: string) => TreeNodeView | undefined;
  /** Every team membership and role a person has. */
  placements: (person: PersonView) => Placement[];
  /**
   * The placements a person would have to leave to work at a node: everything not on that
   * node, above it or below it. Empty if they fit there as they are.
   */
  outside: (person: PersonView, nodeId: string) => Placement[];
}

/** A team membership or a role somewhere in the tree. */
export interface Placement {
  nodeId: string;
  /** Null for a team membership. */
  role: NodeRole | null;
}

/**
 * Disabled and deleted accounts are left out of the tree, its counts and its lists of people
 * to add. Their teams and roles are kept, so re-enabling an account puts them back.
 */
export function treeData(nodes: TreeNodeView[], everyone: PersonView[]): TreeData {
  const people = everyone.filter((p) => p.status !== 'disabled' && p.status !== 'deleted');
  return {
    nodes,
    people,
    childrenOf: (id) =>
      nodes.filter((n) => n.parentId === id).sort((a, b) => a.name.localeCompare(b.name)),
    holders: (nodeId, role) =>
      people.filter((p) => p.roles.some((r) => r.role === role && r.nodeId === nodeId)),
    members: (nodeId) => people.filter((p) => p.memberOf.includes(nodeId)),
    cLevel: people.filter((p) => p.cLevel),
    unassigned: (person) => !person.cLevel && placements(person).length === 0,
    departmentOf,
    placements,
    outside: (person, nodeId) =>
      placements(person).filter(
        (place) => !isAbove(place.nodeId, nodeId) && !isAbove(nodeId, place.nodeId),
      ),
  };

  function placements(person: PersonView): Placement[] {
    return [
      ...person.memberOf.map((nodeId) => ({ nodeId, role: null })),
      ...person.roles.map((r) => ({ nodeId: r.nodeId, role: r.role })),
    ];
  }

  /** Whether `upper` is `lower` itself or one of the nodes above it. */
  function isAbove(upper: string, lower: string): boolean {
    const seen = new Set<string>();
    let node = nodes.find((n) => n.id === lower);
    while (node && !seen.has(node.id)) {
      if (node.id === upper) return true;
      seen.add(node.id);
      node = nodes.find((n) => n.id === node!.parentId);
    }
    return false;
  }

  function departmentOf(nodeId: string): TreeNodeView | undefined {
    const seen = new Set<string>();
    let node = nodes.find((n) => n.id === nodeId);
    let top = node;
    while (node && !seen.has(node.id)) {
      if (node.kind === 'department') return node;
      seen.add(node.id);
      top = node;
      node = nodes.find((n) => n.id === node!.parentId);
    }
    return top;
  }
}

/**
 * One line of the structure, as people: C-level, then
 * each division's executive, each department's manager, each team's team lead, and the team's
 * members under them. Each line belongs to a node, except the C-level line.
 */
export interface OrgRow {
  key: string;
  /** Who holds this place; empty if nobody does yet. */
  names: string[];
  /** Shown when nobody holds the place yet. */
  empty: string;
  /** The block's title: the group's name (or C-level, or Team members). */
  role: string;
  /** One centred line per person: "Name · Title", where the title is their job title or role. */
  lines: string[];
  /** Who each line is about, in the same order as `lines` (for their status dot). */
  lineIds: string[];
  node: TreeNodeView | null;
  member: boolean;
  /** The people in this box, for their own settings (a person's signature). */
  people?: { id: string; name: string }[];
  children: OrgRow[];
}

/** "Name · Title"; a person with no title shows just their name. */
export const personLine = (name: string, title: string | null | undefined) =>
  title ? `${name} · ${title}` : name;

/** The role that heads each kind of node. */
const HEAD_ROLE: Record<NodeKind, NodeRole> = {
  division: 'executive',
  department: 'lead',
  team: 'team_lead',
};

/**
 * A group's members: one box each for a single member, or one block listing everyone from top
 * to bottom when there are two or more.
 */
function memberRows(node: TreeNodeView, members: PersonView[]): OrgRow[] {
  if (members.length === 0) return [];
  if (members.length === 1) {
    const person = members[0]!;
    return [
      {
        key: `${node.id}:${person.id}`,
        names: [person.displayName],
        lines: [personLine(person.displayName, person.jobTitle)],
        lineIds: [person.id],
        empty: '',
        role: node.kind === 'team' ? 'Team member' : `Member · ${node.name}`,
        node,
        member: true,
        people: [{ id: person.id, name: person.displayName }],
        children: [],
      },
    ];
  }
  return [
    {
      key: `${node.id}:members`,
      names: members.map((p) => p.displayName),
      lines: members.map((p) => personLine(p.displayName, p.jobTitle)),
      lineIds: members.map((p) => p.id),
      empty: '',
      role: node.kind === 'team' ? 'Team members' : `Members · ${node.name}`,
      node,
      member: true,
      people: members.map((p) => ({ id: p.id, name: p.displayName })),
      children: [],
    },
  ];
}

export function orgRows(data: TreeData, showEmptyCLevel = false): OrgRow[] {
  const seen = new Set<string>();
  const nodeRow = (node: TreeNodeView): OrgRow => {
    seen.add(node.id);
    const head = HEAD_ROLE[node.kind];
    const heads = ROLES.filter((r) => r !== 'coordinator')
      .sort((a, b) => Number(b === head) - Number(a === head))
      .flatMap((role) => data.holders(node.id, role).map((person) => ({ person, role })));
    const coordinators = data.holders(node.id, 'coordinator');
    const children = data.childrenOf(node.id).filter((c) => !seen.has(c.id));
    return {
      key: node.id,
      names: heads.map((h) => h.person.displayName),
      lines: [
        ...heads.map((h) =>
          personLine(h.person.displayName, h.person.jobTitle || ROLE_LABELS[h.role]),
        ),
        ...coordinators.map((p) =>
          personLine(p.displayName, p.jobTitle || ROLE_LABELS.coordinator),
        ),
      ],
      lineIds: [...heads.map((h) => h.person.id), ...coordinators.map((p) => p.id)],
      empty: `No ${ROLE_LABELS[head].toLowerCase()} yet`,
      role: node.name,
      node,
      member: false,
      people: [...heads.map((h) => h.person), ...coordinators].map((p) => ({
        id: p.id,
        name: p.displayName,
      })),
      children: [...children.map(nodeRow), ...memberRows(node, data.members(node.id))],
    };
  };
  const top = data.nodes
    .filter((n) => !n.parentId || !data.nodes.some((p) => p.id === n.parentId))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(nodeRow);
  if (data.cLevel.length === 0 && !showEmptyCLevel) return top;
  return [
    {
      key: 'c-level',
      names: data.cLevel.map((p) => p.displayName),
      lines: data.cLevel.map((p) => personLine(p.displayName, p.jobTitle)),
      lineIds: data.cLevel.map((p) => p.id),
      empty: 'Nobody in C-level yet',
      role: 'C-level',
      node: null,
      member: false,
      people: data.cLevel.map((p) => ({ id: p.id, name: p.displayName })),
      children: top,
    },
  ];
}

export const shortNames = (row: OrgRow) =>
  row.names.length === 0
    ? row.empty
    : row.names.slice(0, SHOW_FIRST).join(', ') +
      (row.names.length > SHOW_FIRST ? ` +${row.names.length - SHOW_FIRST}` : '');
