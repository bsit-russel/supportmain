import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Put,
  UseGuards,
} from '@nestjs/common';
import type {
  GroupWork,
  ProjectWorkPerson,
  TeamAccess,
  VisibilityGroup,
  VisibilityRules,
  VisibilitySettings,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  loadCustomerGroups,
  loadFinanceGroups,
  loadSpamGroups,
  loadVisibilityRules,
} from '../access/access.service';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { ABILITY_GROUPS, TICKET_KINDS, VISIBILITY_GROUPS } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

/** Super admins always may do everything, so they have no row to change. */
const EDITABLE: readonly VisibilityGroup[] = VISIBILITY_GROUPS.filter((g) => g !== 'global_admin');

const rule = z
  .object({ see: z.boolean(), open: z.boolean(), edit: z.boolean() })
  .strict()
  // Opening needs seeing, and changing needs opening.
  .refine((r) => (r.see || !r.open) && (r.open || !r.edit), {
    message: 'A group can only open what it can see, and only change what it can open.',
  });
const kinds = z.object({ service: rule, project: rule }).strict();
const rulesBody = z.object({
  rules: z
    .object(Object.fromEntries(EDITABLE.map((g) => [g, kinds])) as Record<string, typeof kinds>)
    .strict(),
});
const groupList = z.array(z.enum(ABILITY_GROUPS as [string, ...string[]])).max(10);
const groupsBody = z.object({
  groups: groupList,
});
const financeBody = z
  .object({
    view: groupList,
    edit: groupList,
  })
  .strict()
  // Changing needs seeing.
  .refine((b) => b.edit.every((g) => b.view.includes(g)), {
    message: 'A group can only change what it can see.',
  });
const groupAccessBody = z
  .object({
    service: z.boolean().nullable().optional(),
    project: z.boolean().nullable().optional(),
    teamAccess: z
      .array(
        z
          .object({ targetId: z.string().uuid(), open: z.boolean(), edit: z.boolean() })
          .strict()
          .refine((a) => a.open || !a.edit, {
            message: 'A group can only change what it can open.',
          }),
      )
      .max(200)
      .refine((list) => new Set(list.map((a) => a.targetId)).size === list.length, {
        message: 'A group can only be listed once.',
      })
      .optional(),
  })
  .strict();
const uuid = z.string().uuid();

const WORDS: Record<VisibilityGroup, string> = {
  global_admin: 'Super admins',
  c_level: 'C-level',
  executive: 'Executives',
  lead: 'Managers',
  team_lead: 'Team leads',
  coordinator: 'Coordinators',
  member: 'Team members',
  service_work: 'Service work',
  project_work: 'Project work',
};

/**
 * The Visibility table (who may see, open and change which kind of ticket), what each group may
 * do beyond that (spam, agreements, customers), and per team or department its Service and
 * Project switches and its team-to-team access. Organisation settings, so super admins only; super admins themselves always
 * keep full access, so this can't lock anyone out of changing it.
 */
@Controller('admin/visibility')
@UseGuards(SignedInGuard, PermissionGuard)
@RequirePermission('organisation.configure')
export class VisibilityController {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  @Get()
  get(@CurrentSession() s: ActiveSession): Promise<VisibilitySettings> {
    return withOrganisation(this.pool, s.organisationId, (client) => this.read(client));
  }

  @Put('rules')
  update(@CurrentSession() s: ActiveSession, @Body() input: unknown): Promise<VisibilitySettings> {
    const parsed = rulesBody.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues[0]?.message.startsWith('A group')
          ? parsed.error.issues[0].message
          : 'That table is not valid.',
      );
    }
    const wanted = parsed.data.rules as unknown as VisibilityRules;
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const before = await loadVisibilityRules(client);
      for (const group of EDITABLE) {
        for (const kind of TICKET_KINDS) {
          const from = before[group][kind];
          const to = wanted[group][kind];
          if (from.see === to.see && from.open === to.open && from.edit === to.edit) continue;
          await client.query(
            `INSERT INTO visibility_rules (organisation_id, grp, kind, can_see, can_open, can_edit)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (organisation_id, grp, kind)
             DO UPDATE SET can_see = EXCLUDED.can_see, can_open = EXCLUDED.can_open,
                           can_edit = EXCLUDED.can_edit, updated_at = now()`,
            [s.organisationId, group, kind, to.see, to.open, to.edit],
          );
          await recordAudit(client, s.organisationId, {
            action: 'visibility.changed',
            ...actorOf(s),
            targetType: 'organisation',
            targetId: s.organisationId,
            details: { group: WORDS[group], kind, from: summary(from), to: summary(to) },
          });
        }
      }
      return this.read(client);
    });
  }

  /** Which groups may mark an email ticket as spam (and so block its sender). */
  @Put('spam')
  setSpam(@CurrentSession() s: ActiveSession, @Body() input: unknown): Promise<VisibilitySettings> {
    const groups = parseGroups(input);
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const before = await loadSpamGroups(client);
      await this.saveAbility(client, s, 'mark_spam', 'Mark as spam', before, groups);
      return this.read(client);
    });
  }

  /** Which groups may manage customers and sites; seeing rates comes with it. */
  @Put('customers')
  setCustomers(
    @CurrentSession() s: ActiveSession,
    @Body() input: unknown,
  ): Promise<VisibilitySettings> {
    const groups = parseGroups(input);
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const before = await loadCustomerGroups(client);
      const label = 'Manage customers and sites';
      await this.saveAbility(client, s, 'manage_customers', label, before, groups);
      return this.read(client);
    });
  }

  /** Which groups may see, and which may change, customer agreements (the Agreements table). */
  @Put('finance')
  setFinance(
    @CurrentSession() s: ActiveSession,
    @Body() input: unknown,
  ): Promise<VisibilitySettings> {
    const parsed = financeBody.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues[0]?.message.startsWith('A group')
          ? parsed.error.issues[0].message
          : 'Choose groups from the list.',
      );
    }
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const before = await loadFinanceGroups(client);
      const { view, edit } = parsed.data;
      await this.saveAbility(client, s, 'finance_view', 'See agreements', before.view, view);
      await this.saveAbility(client, s, 'finance_edit', 'Change agreements', before.edit, edit);
      return this.read(client);
    });
  }

  /**
   * One group's Service and Project switches and its team-to-team access, from its spanner
   * window: all saved together or not at all. What is left out stays as it is.
   */
  @Put('groups/:nodeId')
  setGroup(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId') nodeId: string,
    @Body() input: unknown,
  ): Promise<VisibilitySettings> {
    const parsed = groupAccessBody.safeParse(input);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? '';
      throw new BadRequestException(
        message.startsWith('A group') ? message : 'Those settings are not valid.',
      );
    }
    if (!uuid.safeParse(nodeId).success) throw new NotFoundException(NO_GROUP);
    const wanted = parsed.data;
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{
        name: string;
        service: boolean | null;
        project: boolean | null;
      }>(
        `SELECT name, works_service AS service, works_projects AS project
         FROM tree_nodes WHERE id = $1 FOR UPDATE`,
        [nodeId],
      );
      const group = rows[0];
      if (!group) throw new NotFoundException(NO_GROUP);
      const audit = (
        action: 'visibility.group_work_changed' | 'visibility.team_access_changed',
        details: Record<string, string>,
      ) =>
        recordAudit(client, s.organisationId, {
          action,
          ...actorOf(s),
          targetType: 'node',
          targetId: nodeId,
          details: { name: group.name, ...details },
        });

      for (const [kind, column] of [
        ['service', 'works_service'],
        ['project', 'works_projects'],
      ] as const) {
        const to = wanted[kind];
        if (to === undefined || to === group[kind]) continue;
        await client.query(`UPDATE tree_nodes SET ${column} = $2 WHERE id = $1`, [nodeId, to]);
        await audit('visibility.group_work_changed', {
          ticketKind: kind,
          from: switchWord(group[kind]),
          to: switchWord(to),
        });
      }

      if (wanted.teamAccess) {
        if (wanted.teamAccess.some((a) => a.targetId === nodeId)) {
          throw new BadRequestException('A group already works its own tickets.');
        }
        const targets = await client.query<{ id: string; name: string }>(
          'SELECT id, name FROM tree_nodes WHERE id = ANY($1::uuid[])',
          [wanted.teamAccess.map((a) => a.targetId)],
        );
        const nameOf = new Map(targets.rows.map((t) => [t.id, t.name]));
        if (!wanted.teamAccess.every((a) => nameOf.has(a.targetId))) {
          throw new BadRequestException('One of those groups no longer exists.');
        }
        const had = await client.query<{
          targetId: string;
          name: string;
          open: boolean;
          edit: boolean;
        }>(
          `SELECT a.target_node_id AS "targetId", n.name, a.can_open AS open, a.can_edit AS edit
           FROM node_ticket_access a JOIN tree_nodes n ON n.id = a.target_node_id
           WHERE a.node_id = $1`,
          [nodeId],
        );
        const before = new Map(had.rows.map((a) => [a.targetId, a]));
        const kept = new Set(wanted.teamAccess.map((a) => a.targetId));
        for (const gone of had.rows.filter((a) => !kept.has(a.targetId))) {
          await client.query(
            'DELETE FROM node_ticket_access WHERE node_id = $1 AND target_node_id = $2',
            [nodeId, gone.targetId],
          );
          await audit('visibility.team_access_changed', {
            targetGroup: gone.name,
            from: summary({ see: true, ...gone }),
            to: 'nothing extra',
          });
        }
        for (const a of wanted.teamAccess) {
          const was = before.get(a.targetId);
          if (was && was.open === a.open && was.edit === a.edit) continue;
          await client.query(
            `INSERT INTO node_ticket_access
               (organisation_id, node_id, target_node_id, can_open, can_edit)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (organisation_id, node_id, target_node_id)
             DO UPDATE SET can_open = EXCLUDED.can_open, can_edit = EXCLUDED.can_edit`,
            [s.organisationId, nodeId, a.targetId, a.open, a.edit],
          );
          await audit('visibility.team_access_changed', {
            targetGroup: nameOf.get(a.targetId)!,
            from: was ? summary({ see: true, ...was }) : 'nothing extra',
            to: summary({ see: true, ...a }),
          });
        }
      }
      return this.read(client);
    });
  }

  /**
   * Takes a project work mark off a person who was marked by name before groups had switches.
   * New ones can't be given: the group's switches say who does which work.
   */
  @Delete('project-work/:userId')
  removeProjectWork(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
  ): Promise<VisibilitySettings> {
    if (!uuid.safeParse(userId).success) {
      throw new NotFoundException('That person does not exist.');
    }
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `UPDATE users SET project_work = false WHERE id = $1 AND project_work
         RETURNING display_name AS name`,
        [userId],
      );
      if (rows[0]) {
        await recordAudit(client, s.organisationId, {
          action: 'visibility.project_work_changed',
          ...actorOf(s),
          targetType: 'user',
          targetId: userId,
          details: { name: rows[0].name, doesProjectWork: false },
        });
      }
      return this.read(client);
    });
  }

  /** Saves which groups hold an ability, recording each group that changed. */
  private async saveAbility(
    client: PoolClient,
    s: ActiveSession,
    ability: 'mark_spam' | 'finance_view' | 'finance_edit' | 'manage_customers',
    label: string,
    before: readonly VisibilityGroup[],
    groups: readonly string[],
  ): Promise<void> {
    for (const group of ABILITY_GROUPS) {
      const allowed = groups.includes(group);
      if (before.includes(group) === allowed) continue;
      await client.query(
        `INSERT INTO group_abilities (organisation_id, ability, grp, allowed)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organisation_id, ability, grp)
         DO UPDATE SET allowed = EXCLUDED.allowed, updated_at = now()`,
        [s.organisationId, ability, group, allowed],
      );
      await recordAudit(client, s.organisationId, {
        action: 'visibility.changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: { group: WORDS[group], ability: label, to: allowed ? 'allowed' : 'not allowed' },
      });
    }
  }

  private async read(client: PoolClient): Promise<VisibilitySettings> {
    const groups = await client.query<GroupWork>(
      `SELECT id, name, kind, parent_id AS "parentId", works_service AS service,
              works_projects AS project
       FROM tree_nodes ORDER BY name, id`,
    );
    const access = await client.query<TeamAccess>(
      `SELECT a.node_id AS "nodeId", a.target_node_id AS "targetId", a.can_open AS open,
              a.can_edit AS edit
       FROM node_ticket_access a
       JOIN tree_nodes n ON n.id = a.node_id JOIN tree_nodes t ON t.id = a.target_node_id
       ORDER BY n.name, n.id, t.name, t.id`,
    );
    const people = await client.query<ProjectWorkPerson>(
      `SELECT id, display_name AS "displayName" FROM users
       WHERE project_work AND status <> 'deleted' ORDER BY display_name, id`,
    );
    return {
      rules: await loadVisibilityRules(client),
      customerGroups: await loadCustomerGroups(client),
      spamGroups: await loadSpamGroups(client),
      financeViewGroups: (await loadFinanceGroups(client)).view,
      financeEditGroups: (await loadFinanceGroups(client)).edit,
      groups: groups.rows,
      teamAccess: access.rows,
      people: people.rows,
    };
  }
}

const NO_GROUP = 'That team or department does not exist.';

const switchWord = (value: boolean | null) =>
  value === null ? 'follows the group above' : value ? 'on' : 'off';

function parseGroups(input: unknown): string[] {
  const parsed = groupsBody.safeParse(input);
  if (!parsed.success) throw new BadRequestException('Choose groups from the list.');
  return parsed.data.groups;
}

function summary(r: { see: boolean; open: boolean; edit: boolean }): string {
  const parts = [r.see && 'see', r.open && 'open', r.edit && 'change'].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing';
}
