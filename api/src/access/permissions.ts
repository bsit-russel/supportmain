/**
 * Who may do what, worked out from role grants on the management tree.
 *
 * - A super admin may do everything, everywhere in the organisation.
 * - C-level manages everything in the organisation (the tree, people, tickets and reports),
 *   but not its settings or who is a super admin.
 * - An executive manages the divisions they sit on: the departments below, their managers and
 *   coordinators, and everything further down.
 * - A lead, team lead or coordinator grant sits on a node and applies to that node and every node
 *   below it, to any depth. So adding a level to the tree needs no code change.
 * - Being a member of a node (usually a team) lets a person work that node's tickets and
 *   tasks. Membership does not flow downwards: a member of a department is not
 *   automatically a member of its teams.
 *
 * This file is pure (no database), so the rules can be tested thoroughly.
 */

import type { TicketKind, VisibilityGroup, VisibilityRules } from '@supportmain/shared';

export const PERMISSIONS = [
  /** Organisation-wide settings: mailboxes, SLA policies, business hours. Super admin only. */
  'organisation.configure',
  /** Add, rename and remove nodes in a branch, and choose their leads. */
  'tree.manage',
  /** Add people to the teams in a branch, and remove them. */
  'people.manage',
  /** See reports for a branch. */
  'reports.view',
  /** Assign new tickets from the Unassigned pool, and reassign tickets. */
  'tickets.assign',
  /** Work a node's tickets and tasks. */
  'tickets.work',
  /**
   * Add and change customer companies, their email domains, sites and contacts (including VIP),
   * and see rates. Held through the groups ticked in Visibility, not through a role or node.
   */
  'customers.manage',
  /** Add and change the canned responses shared with everyone. */
  'responses.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
/**
 * - c_level: organisation-wide, above every executive;
 * - executive: sits on a division, above its departments;
 * - lead: the manager of a branch (for example the head of Support), who runs the teams
 *   and people in it;
 * - team_lead: runs the work of their own team (and anything below it), but does not
 *   manage people or the tree;
 * - coordinator: assigns new tickets in their branch.
 */
export type Role = 'global_admin' | 'c_level' | 'executive' | 'lead' | 'team_lead' | 'coordinator';

/** What each grant (and plain membership) allows on the nodes it covers. */
export const ROLE_PERMISSIONS: Record<Role | 'member', readonly Permission[]> = {
  global_admin: PERMISSIONS,
  c_level: [
    'tree.manage',
    'people.manage',
    'reports.view',
    'tickets.assign',
    'tickets.work',
    'responses.manage',
  ],
  executive: [
    'tree.manage',
    'people.manage',
    'reports.view',
    'tickets.assign',
    'tickets.work',
    'responses.manage',
  ],
  lead: [
    'tree.manage',
    'people.manage',
    'reports.view',
    'tickets.assign',
    'tickets.work',
    'responses.manage',
  ],
  team_lead: ['reports.view', 'tickets.assign', 'tickets.work'],
  coordinator: ['tickets.assign', 'tickets.work', 'responses.manage'],
  member: ['tickets.work'],
};

const PROJECT_ROLES: readonly Role[] = [
  'global_admin',
  'c_level',
  'executive',
  'lead',
  'coordinator',
];

/** Permissions that only make sense for the whole organisation, not for one node. */
const ORGANISATION_WIDE: readonly Permission[] = ['organisation.configure'];
/** Permissions that never sit on a node: the ones above, and managing customers. */
const NOT_ON_NODES: readonly Permission[] = [...ORGANISATION_WIDE, 'customers.manage'];

export interface TreeNode {
  id: string;
  parentId: string | null;
}

export interface Grant {
  role: Role;
  /** Null for a super admin or C-level grant. */
  nodeId: string | null;
}

/** The groups the Visibility table has a row for, in the order the table shows them. */
export const VISIBILITY_GROUPS: readonly VisibilityGroup[] = [
  'global_admin',
  'c_level',
  'executive',
  'lead',
  'team_lead',
  'coordinator',
  'member',
  'service_work',
  'project_work',
];

/** The two rows of the Visibility table that come from a group's switches, not from a role. */
export const WORK_GROUPS: Record<TicketKind, VisibilityGroup> = {
  service: 'service_work',
  project: 'project_work',
};
const isWorkGroup = (g: VisibilityGroup) => g === 'service_work' || g === 'project_work';

/** The groups a per-group ability (spam, agreements, customers) can be given to. */
export const ABILITY_GROUPS: readonly VisibilityGroup[] = VISIBILITY_GROUPS.filter(
  (g) => g !== 'global_admin' && !isWorkGroup(g),
);

export const TICKET_KINDS: readonly TicketKind[] = ['service', 'project'];

/** What a group may do with tickets: see them in lists, open them, change them. */
export type TicketAction = 'see' | 'open' | 'edit';

/**
 * Until an admin changes the table, every group may see, open and change everything its place
 * in the tree allows, so nothing differs from before the table existed.
 */
export function defaultRules(): VisibilityRules {
  const rule = () => ({ see: true, open: true, edit: true });
  return Object.fromEntries(
    VISIBILITY_GROUPS.map((g) => [g, { service: rule(), project: rule() }]),
  ) as VisibilityRules;
}

/**
 * The groups that may mark an email ticket as spam (which blocks the sender) until an admin
 * changes it: coordinators and the management levels above them, not team leads or members.
 */
export const DEFAULT_SPAM_GROUPS: readonly VisibilityGroup[] = [
  'c_level',
  'executive',
  'lead',
  'coordinator',
];

/**
 * The groups that may see (and change) customer agreements and their finance details until an
 * admin changes it: managers and above. Coordinators, team leads and
 * members never get it unless an admin ticks them.
 */
export const DEFAULT_FINANCE_GROUPS: readonly VisibilityGroup[] = ['c_level', 'executive', 'lead'];

/**
 * The groups that may manage customers and sites (and see rates) until an admin changes it:
 * the ones that always could.
 */
export const DEFAULT_CUSTOMER_GROUPS: readonly VisibilityGroup[] = [
  'c_level',
  'executive',
  'lead',
  'coordinator',
];

/**
 * A person's Service and Project switches: true when a group of theirs has it on, false when
 * theirs has it off, null when nothing is set and only the Visibility table decides.
 */
export type WorkSwitches = Record<TicketKind, boolean | null>;

/** A group whose tickets the person may also see, and perhaps open and change. */
export interface ExtraAccess {
  targetId: string;
  open: boolean;
  edit: boolean;
}

export interface AccessOptions {
  /** The groups an admin allows to mark spam (see DEFAULT_SPAM_GROUPS). */
  spamGroups?: readonly VisibilityGroup[];
  /** The groups that may see and change the Agreements table (see DEFAULT_FINANCE_GROUPS). */
  financeViewGroups?: readonly VisibilityGroup[];
  financeEditGroups?: readonly VisibilityGroup[];
  /** The saved Visibility table (see defaultRules for what an untouched one holds). */
  rules?: VisibilityRules;
  /** The groups that may manage customers and sites (see DEFAULT_CUSTOMER_GROUPS). */
  customerGroups?: readonly VisibilityGroup[];
  /** The Service and Project switches of the person's own groups. */
  works?: WorkSwitches;
  /** Team-to-team access of the person's own groups. */
  extraAccess?: readonly ExtraAccess[];
}

export interface AccessSummary {
  globalAdmin: boolean;
  /** C-level: manages the whole organisation, short of its settings. */
  cLevel: boolean;
  /** Holds the coordinator role somewhere. */
  coordinator: boolean;
  /** May create project tickets and change a ticket's kind (admins, managers, coordinators). */
  projects: boolean;
  /** May mark an email ticket as spam and block its sender (set in Visibility). */
  markSpam: boolean;
  /** May see, and may change, the Agreements table (set in Visibility). */
  financeView: boolean;
  financeEdit: boolean;
  /** May manage customers and sites, and see rates (set in Visibility). */
  manageCustomers: boolean;
  /** Teams whose tickets the person may also open and change (team-to-team access). */
  teamAccess: { open: string[]; edit: string[] };
  /** The kinds of ticket the person may open and change (the Visibility table). */
  kinds: { open: TicketKind[]; edit: TicketKind[] };
  /** Node ID to the permissions held there. Only nodes with at least one permission. */
  nodes: Record<string, Permission[]>;
}

export class Access {
  readonly globalAdmin: boolean;
  readonly cLevel: boolean;
  /** Holds the coordinator role somewhere: the Unassigned pool is their main job. */
  readonly coordinator: boolean;
  /**
   * Whether the person may create project tickets and change a ticket's kind: super admins,
   * C-level, executives, managers and coordinators; not team leads or members.
   */
  readonly projects: boolean;
  /** May mark an email ticket as spam and block its sender (super admins always may). */
  readonly markSpam: boolean;
  /** May see the Agreements table, and may change it (super admins always may). */
  readonly financeView: boolean;
  readonly financeEdit: boolean;
  /** May manage customers and sites, and see rates (super admins always may). */
  readonly manageCustomers: boolean;
  private readonly works: WorkSwitches;
  private readonly extra: Record<TicketAction, readonly string[]>;
  private readonly byNode = new Map<string, Set<Permission>>();
  /** The groups the person belongs to, for the Visibility table. */
  readonly groups: readonly VisibilityGroup[];
  private readonly rules: VisibilityRules;

  constructor(
    nodes: readonly TreeNode[],
    grants: readonly Grant[],
    memberOf: readonly string[],
    options: AccessOptions = {},
  ) {
    this.rules = options.rules ?? defaultRules();
    const groups = new Set<VisibilityGroup>(grants.map((g) => g.role));
    if (memberOf.length > 0 || groups.size === 0) groups.add('member');
    const works = options.works ?? { service: null, project: null };
    // Super admins and C-level stand above the teams, so no team's switch takes from them.
    const above = grants.some((g) => g.role === 'global_admin' || g.role === 'c_level');
    this.works = {
      service: above && works.service === false ? null : works.service,
      project: above && works.project === false ? null : works.project,
    };
    for (const kind of TICKET_KINDS) if (this.works[kind]) groups.add(WORK_GROUPS[kind]);
    this.groups = [...groups];

    this.globalAdmin = grants.some((g) => g.role === 'global_admin');
    this.cLevel = grants.some((g) => g.role === 'c_level');
    this.coordinator = grants.some((g) => g.role === 'coordinator');
    this.projects = grants.some((g) => PROJECT_ROLES.includes(g.role));
    const spamGroups = options.spamGroups ?? DEFAULT_SPAM_GROUPS;
    const inGroups = (list: readonly VisibilityGroup[]) =>
      this.groups.some((g) => !isWorkGroup(g) && list.includes(g));
    this.markSpam = this.globalAdmin || inGroups(spamGroups);
    // Someone with no place at all counts as a member for the ticket rules, but holds nothing.
    this.manageCustomers =
      this.globalAdmin ||
      ((grants.length > 0 || memberOf.length > 0) &&
        inGroups(options.customerGroups ?? DEFAULT_CUSTOMER_GROUPS));
    // Changing needs seeing, so a group ticked only for change still sees.
    this.financeEdit =
      this.globalAdmin || inGroups(options.financeEditGroups ?? DEFAULT_FINANCE_GROUPS);
    this.financeView =
      this.financeEdit || inGroups(options.financeViewGroups ?? DEFAULT_FINANCE_GROUPS);

    const parentOf = new Map(nodes.map((n) => [n.id, n.parentId]));
    const rolesOn = new Map<string, Role[]>();
    for (const grant of grants) {
      if (grant.nodeId === null) continue;
      rolesOn.set(grant.nodeId, [...(rolesOn.get(grant.nodeId) ?? []), grant.role]);
    }
    const members = new Set(memberOf);

    // Access to a group's tickets covers the groups below it, like everything on the tree.
    const under = (targets: ReadonlySet<string>) =>
      nodes
        .filter((node) => {
          const seen = new Set<string>();
          for (
            let id: string | null = node.id;
            id && !seen.has(id);
            id = parentOf.get(id) ?? null
          ) {
            if (targets.has(id)) return true;
            seen.add(id);
          }
          return false;
        })
        .map((node) => node.id);
    const extra = options.extraAccess ?? [];
    const targets = (wanted: (e: ExtraAccess) => boolean) =>
      under(new Set(extra.filter(wanted).map((e) => e.targetId)));
    this.extra = {
      see: targets(() => true),
      open: targets((e) => e.open || e.edit),
      edit: targets((e) => e.edit),
    };

    for (const node of nodes) {
      const held = new Set<Permission>();
      if (this.globalAdmin) {
        for (const p of PERMISSIONS) if (!NOT_ON_NODES.includes(p)) held.add(p);
      }
      if (this.cLevel) for (const p of ROLE_PERMISSIONS.c_level) held.add(p);
      if (members.has(node.id)) for (const p of ROLE_PERMISSIONS.member) held.add(p);
      // Walk up to the root, picking up grants on this node and every node above it.
      const seen = new Set<string>();
      for (let id: string | null = node.id; id && !seen.has(id); id = parentOf.get(id) ?? null) {
        seen.add(id);
        for (const role of rolesOn.get(id) ?? []) {
          for (const p of ROLE_PERMISSIONS[role]) if (!NOT_ON_NODES.includes(p)) held.add(p);
        }
      }
      if (held.size) this.byNode.set(node.id, held);
    }
  }

  /**
   * The kinds of ticket the person may do something with. A person in several groups gets what
   * any of them allows, and a super admin always gets everything, so the table can never lock
   * the people who change it out. A team whose switch for a kind is off doesn't work that kind.
   */
  kindsFor(action: TicketAction): TicketKind[] {
    if (this.globalAdmin) return [...TICKET_KINDS];
    return TICKET_KINDS.filter(
      (kind) =>
        this.works[kind] !== false &&
        this.groups.some(
          (g) => (!isWorkGroup(g) || g === WORK_GROUPS[kind]) && this.rules[g][kind][action],
        ),
    );
  }

  /** Whether the person may do this with that kind of ticket in general (not one ticket). */
  mayDo(action: TicketAction, kind: TicketKind): boolean {
    return this.kindsFor(action).includes(kind);
  }

  /**
   * The teams whose tickets the person may also see, open or change through team-to-team
   * access, of either kind, whatever the Visibility table and the switches say.
   */
  extraTeams(action: TicketAction): readonly string[] {
    return this.extra[action];
  }

  /** Like mayDo, for a ticket in a known team: team-to-team access counts too. */
  mayDoIn(action: TicketAction, kind: TicketKind, teamId: string | null): boolean {
    return this.mayDo(action, kind) || (teamId !== null && this.extra[action].includes(teamId));
  }

  /** Whether the person's view covers the whole organisation: a super admin or C-level. */
  get organisationWide(): boolean {
    return this.globalAdmin || this.cLevel;
  }

  /**
   * Whether the person holds a permission. Without a node, it asks about the whole
   * organisation: a super admin has everything there, and C-level has what C-level holds
   * (but never the organisation's settings). With a node, it asks about that node.
   */
  can(permission: Permission, nodeId?: string): boolean {
    if (ORGANISATION_WIDE.includes(permission)) return this.globalAdmin;
    if (permission === 'customers.manage') return this.manageCustomers;
    if (nodeId === undefined) {
      return this.globalAdmin || (this.cLevel && ROLE_PERMISSIONS.c_level.includes(permission));
    }
    return this.byNode.get(nodeId)?.has(permission) ?? false;
  }

  /** The nodes where the person holds a permission (one that sits on nodes). */
  nodesWhere(permission: Permission): string[] {
    return [...this.byNode].filter(([, held]) => held.has(permission)).map(([id]) => id);
  }

  summary(): AccessSummary {
    const nodes: Record<string, Permission[]> = {};
    for (const [id, held] of this.byNode) {
      nodes[id] = PERMISSIONS.filter((p) => held.has(p));
    }
    return {
      globalAdmin: this.globalAdmin,
      cLevel: this.cLevel,
      coordinator: this.coordinator,
      projects: this.projects,
      markSpam: this.markSpam,
      financeView: this.financeView,
      financeEdit: this.financeEdit,
      manageCustomers: this.manageCustomers,
      teamAccess: { open: [...this.extra.open], edit: [...this.extra.edit] },
      kinds: { open: this.kindsFor('open'), edit: this.kindsFor('edit') },
      nodes,
    };
  }
}
