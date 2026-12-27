import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import type {
  TicketKind,
  VisibilityGroup,
  VisibilityRule,
  VisibilityRules,
} from '@supportmain/shared';
import {
  Access,
  defaultRules,
  type Grant,
  type Role,
  type TreeNode,
  VISIBILITY_GROUPS,
  DEFAULT_SPAM_GROUPS,
  DEFAULT_FINANCE_GROUPS,
  DEFAULT_CUSTOMER_GROUPS,
  ABILITY_GROUPS,
  type ExtraAccess,
  type WorkSwitches,
} from './permissions';

/** The saved Visibility table: a group or kind with no row keeps the default (everything on). */
export async function loadVisibilityRules(client: PoolClient): Promise<VisibilityRules> {
  const rules = defaultRules();
  const { rows } = await client.query<{
    grp: string;
    kind: TicketKind;
    can_see: boolean;
    can_open: boolean;
    can_edit: boolean;
  }>('SELECT grp, kind, can_see, can_open, can_edit FROM visibility_rules');
  for (const r of rows) {
    const group = VISIBILITY_GROUPS.find((g) => g === r.grp);
    if (!group) continue;
    const rule: VisibilityRule = { see: r.can_see, open: r.can_open, edit: r.can_edit };
    rules[group][r.kind] = rule;
  }
  return rules;
}

/** The groups with an ability: the saved choices, or the default where none is saved. */
export async function loadAbilityGroups(
  client: PoolClient,
  ability: 'mark_spam' | 'finance_view' | 'finance_edit' | 'manage_customers',
  defaults: readonly VisibilityGroup[],
): Promise<VisibilityGroup[]> {
  const { rows } = await client.query<{ grp: string; allowed: boolean }>(
    'SELECT grp, allowed FROM group_abilities WHERE ability = $1',
    [ability],
  );
  const saved = new Map(rows.map((r) => [r.grp, r.allowed]));
  return ABILITY_GROUPS.filter((g) => saved.get(g) ?? defaults.includes(g));
}

/** The groups allowed to mark spam: the saved choices, or the default where none is saved. */
export function loadSpamGroups(client: PoolClient): Promise<VisibilityGroup[]> {
  return loadAbilityGroups(client, 'mark_spam', DEFAULT_SPAM_GROUPS);
}

/** The groups allowed to see, and to change, the Agreements table. */
export async function loadFinanceGroups(
  client: PoolClient,
): Promise<{ view: VisibilityGroup[]; edit: VisibilityGroup[] }> {
  return {
    view: await loadAbilityGroups(client, 'finance_view', DEFAULT_FINANCE_GROUPS),
    edit: await loadAbilityGroups(client, 'finance_edit', DEFAULT_FINANCE_GROUPS),
  };
}

/** The groups allowed to manage customers and sites, and so to see rates. */
export function loadCustomerGroups(client: PoolClient): Promise<VisibilityGroup[]> {
  return loadAbilityGroups(client, 'manage_customers', DEFAULT_CUSTOMER_GROUPS);
}

/** Loads what one person may do, from the tree, their grants and their memberships. */
export async function loadAccess(client: PoolClient, userId: string): Promise<Access> {
  // One after another: a pg client runs one query at a time.
  const nodes = await client.query<TreeNode & WorkSwitches>(
    `SELECT id, parent_id AS "parentId", works_service AS service, works_projects AS project
     FROM tree_nodes`,
  );
  const grants = await client.query<{ role: Role; nodeId: string | null }>(
    'SELECT role, node_id AS "nodeId" FROM role_grants WHERE user_id = $1',
    [userId],
  );
  const memberships = await client.query<{ nodeId: string }>(
    'SELECT node_id AS "nodeId" FROM memberships WHERE user_id = $1',
    [userId],
  );
  const person = await client.query<{ projectWork: boolean }>(
    'SELECT project_work AS "projectWork" FROM users WHERE id = $1',
    [userId],
  );
  const byId = new Map(nodes.rows.map((n) => [n.id, n]));
  /** A group and every group above it, nearest first. */
  const upFrom = (start: string) => {
    const path: (TreeNode & WorkSwitches)[] = [];
    const seen = new Set<string>();
    for (let id: string | null = start; id && !seen.has(id);) {
      seen.add(id);
      const node = byId.get(id);
      if (!node) break;
      path.push(node);
      id = node.parentId;
    }
    return path;
  };
  const places = [
    ...memberships.rows.map((m) => m.nodeId),
    ...grants.rows.flatMap((g) => g.nodeId ?? []),
  ].map(upFrom);
  // Each place follows its nearest group with the switch set. On in any place wins; off counts
  // only when every place says so. A person still marked by name does both kinds of work.
  const switchFor = (kind: TicketKind): boolean | null => {
    if (person.rows[0]?.projectWork) return true;
    const set = places.map((path) => path.find((n) => n[kind] !== null)?.[kind] ?? null);
    if (set.includes(true)) return true;
    return set.length > 0 && set.every((v) => v === false) ? false : null;
  };
  // Team-to-team access given to any of those groups, or to one above them.
  const mine = [...new Set(places.flat().map((n) => n.id))];
  const extra = await client.query<ExtraAccess>(
    `SELECT target_node_id AS "targetId", can_open AS open, can_edit AS edit
     FROM node_ticket_access WHERE node_id = ANY($1::uuid[])`,
    [mine],
  );
  const finance = await loadFinanceGroups(client);
  return new Access(
    nodes.rows,
    grants.rows as Grant[],
    memberships.rows.map((m) => m.nodeId),
    {
      rules: await loadVisibilityRules(client),
      spamGroups: await loadSpamGroups(client),
      financeViewGroups: finance.view,
      financeEditGroups: finance.edit,
      customerGroups: await loadCustomerGroups(client),
      works: { service: switchFor('service'), project: switchFor('project') },
      extraAccess: extra.rows,
    },
  );
}

@Injectable()
export class AccessService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  forUser(organisationId: string, userId: string): Promise<Access> {
    return withOrganisation(this.pool, organisationId, (client) => loadAccess(client, userId));
  }
}
