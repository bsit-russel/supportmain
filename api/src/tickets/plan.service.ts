import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  AddSubtaskRequest,
  CompleteSubtaskRequest,
  ReopenSubtaskRequest,
  BookSubtaskRequest,
  MyProjectSubtask,
  ProjectPhaseView,
  ProjectPlan,
  ProjectSubtaskView,
  ProjectTemplateDetail,
  ProjectTemplateSummary,
  UpdateSubtaskRequest,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import type { ActiveSession } from '../auth/sessions';
import { actorOf, recordAudit } from '../audit/audit';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService } from '../realtime/notifications.service';
import { recordChanges } from './history';
import { buildBillingPdf, toBillingCsv, type BillingInput, type BillingRow } from './plan-billing';
import { buildPlanReport } from './plan-report';
import { addTemplatePhases, readPhases, snapshotPlan } from './plan-templates';
import { formatReference } from './references';
import { kindCondition, TicketsService } from './tickets.service';
import { TimeService } from './time.service';
import { ticketWorkers } from './watchers';

const NO_PERMISSION = 'You don’t have permission to do that.';

interface PhaseRow {
  id: string;
  name: string;
}

interface SubtaskRow {
  id: string;
  phase_id: string;
  title: string;
  done_at: Date | null;
  started_at: Date | null;
  on_hold_at: Date | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_external: string | null;
  due_date: string | null;
  due_time: string | null;
  scheduled_start: Date | null;
  scheduled_end: Date | null;
  remind_minutes: number | null;
}

export interface SubtaskFields {
  title?: string;
  ownerUserId?: string | null;
  ownerExternal?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
}

/**
 * A project ticket's plan: ordered phases holding
 * subtasks that are ticked off. Whoever may change the ticket (its team, its assignee, the
 * people who assign from the Unassigned pool) and the roles that can create projects change
 * the plan; a subtask's agent owner can also tick it and book their own time for it. Anyone
 * who can see the ticket sees the plan. Every change goes in the ticket's history.
 */
@Injectable()
export class PlanService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly tickets: TicketsService,
    private readonly time: TimeService,
    private readonly notifications: NotificationsService,
  ) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  /** The ticket's id, once it is known to be a project ticket the person can see. */
  private async project(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<string> {
    const id = await this.tickets.resolve(client, s, access, ticket);
    const { rows } = await client.query<{ kind: string }>(
      'SELECT kind FROM tickets WHERE work_item_id = $1',
      [id],
    );
    if (rows[0]?.kind !== 'project') {
      throw new BadRequestException('Only project tickets have a plan.');
    }
    return id;
  }

  /** Whether this project ticket's kind is theirs to open or change, or team-to-team access gives it. */
  private async mayDoOn(
    client: PoolClient,
    access: Access,
    action: 'open' | 'edit',
    id: string,
  ): Promise<boolean> {
    const { rows } = await client.query<{ team: string | null }>(
      'SELECT team_node_id AS team FROM work_items WHERE id = $1',
      [id],
    );
    return access.mayDoIn(action, 'project', rows[0]?.team ?? null);
  }

  /** Whether the person may change the plan: the ticket's team or the project roles. */
  private async mayEdit(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<boolean> {
    // The Visibility table's Change column limits everyone, project roles included.
    if (access.projects && access.mayDo('edit', 'project')) return true;
    try {
      await this.tickets.resolveWorkable(client, s, access, ticket);
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  /** Completed work is part of the record, so it can't be edited or removed until reopened. */
  private notCompleted(subtask: { done_at: Date | null }): void {
    if (subtask.done_at) {
      throw new ConflictException(
        'This subtask is complete. A manager or project manager must reopen it first.',
      );
    }
  }

  /** An internal note on the ticket, written by the person, with optional time spent on it. */
  private async internalNote(
    client: PoolClient,
    s: ActiveSession,
    id: string,
    body: string,
    time?: { minutes: number; billable?: boolean } | null,
    subtaskId?: string,
  ): Promise<void> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO messages (organisation_id, work_item_id, kind, author_user_id, body, is_resolution,
                             project_subtask_id)
       VALUES ($1, $2, 'note', $3, $4, false, $5) RETURNING id`,
      [s.organisationId, id, s.userId, body, subtaskId ?? null],
    );
    if (time) {
      // Only the duration matters here, so it isn't checked for overlap.
      await this.time.addDurationWithMessage(
        client,
        s,
        id,
        rows[0]!.id,
        time.minutes,
        time.billable,
      );
    }
    // A first note puts a new ticket in progress, like any internal note.
    await client.query(
      `UPDATE work_items SET status = CASE WHEN status = 'new' THEN 'open'::work_item_status
                                           ELSE status END, updated_at = now() WHERE id = $1`,
      [id],
    );
  }

  /**
   * Marks a subtask complete: the subtask's agent or a
   * plan editor, with a required note that is posted as an internal note, and optional time.
   * Completion is final: only reopening (project roles) undoes it. The subtask that finishes
   * its phase may add a note about the phase too.
   */
  async complete(
    s: ActiveSession,
    access: Access,
    ticket: string,
    subtaskId: string,
    input: CompleteSubtaskRequest,
  ): Promise<ProjectPlan> {
    const note = input.note.trim();
    if (!note) throw new BadRequestException('Say how it went, in a note.');
    return this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      await this.notCancelled(client, id);
      const before = await this.subtaskOf(client, id, subtaskId);
      const editor = await this.mayEdit(client, s, access, ticket);
      if (!editor && before.owner_id !== s.userId) {
        throw new ForbiddenException(
          'Only the ticket’s team, project managers and the subtask’s owner can do that.',
        );
      }
      if (before.done_at) throw new ConflictException('This subtask is already complete.');
      if ((await this.timeRequired(client)) && !(input.time && input.time.minutes > 0)) {
        throw new BadRequestException(
          'Time spent is compulsory here. Enter more than 0 minutes to complete this subtask.',
        );
      }
      // Lock the phase so two people finishing its last subtasks together, or a removal of the
      // phase meanwhile, are handled one at a time.
      await client.query('SELECT 1 FROM project_phases WHERE id = $1 FOR UPDATE', [
        before.phase_id,
      ]);
      const phase = await this.phaseOf(client, id, before.phase_id);
      await client.query(
        `UPDATE project_subtasks SET done_at = now(), done_by_user_id = $2, updated_at = now(),
             started_at = COALESCE(started_at, now()), on_hold_at = NULL
         WHERE id = $1`,
        [subtaskId, s.userId],
      );
      await this.internalNote(
        client,
        s,
        id,
        `Subtask complete: “${before.title}” (${phase.name})\n\n${note}`,
        input.time,
        subtaskId,
      );
      const open = await client.query(
        'SELECT 1 FROM project_subtasks WHERE phase_id = $1 AND done_at IS NULL LIMIT 1',
        [before.phase_id],
      );
      const phaseDone = open.rowCount === 0;
      const phaseNote = input.phaseNote?.trim();
      if (phaseDone && phaseNote) {
        await this.internalNote(client, s, id, `Phase complete: “${phase.name}”\n\n${phaseNote}`);
      }
      await this.log(
        client,
        s,
        id,
        `Completed the subtask “${before.title}”${phaseDone ? ` and so the phase “${phase.name}”` : ''}`,
      );
      return this.load(client, id, editor, access.projects);
    });
  }

  /** Reopens a completed subtask: project roles and managers and up, with a reason. */
  async reopen(
    s: ActiveSession,
    access: Access,
    ticket: string,
    subtaskId: string,
    input: ReopenSubtaskRequest,
  ): Promise<ProjectPlan> {
    const reason = input.reason.trim();
    if (!reason) throw new BadRequestException('Say why it is being reopened.');
    return this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      if (!access.projects || !(await this.mayDoOn(client, access, 'edit', id))) {
        throw new ForbiddenException('Only managers and project managers can reopen a subtask.');
      }
      await this.notCancelled(client, id);
      const before = await this.subtaskOf(client, id, subtaskId);
      if (!before.done_at) throw new ConflictException('This subtask is not complete.');
      await client.query('SELECT 1 FROM project_phases WHERE id = $1 FOR UPDATE', [
        before.phase_id,
      ]);
      await client.query(
        `UPDATE project_subtasks SET done_at = NULL, done_by_user_id = NULL, updated_at = now(),
             started_at = COALESCE(started_at, now())
         WHERE id = $1`,
        [subtaskId],
      );
      const phase = await this.phaseOf(client, id, before.phase_id);
      await this.internalNote(
        client,
        s,
        id,
        `Subtask reopened: “${before.title}” (${phase.name})\n\n${reason}`,
      );
      await this.log(client, s, id, `Reopened the subtask “${before.title}”`);
      return this.load(client, id, await this.mayEdit(client, s, access, ticket), true);
    });
  }

  /** The person may change the plan and the ticket isn't cancelled. */
  private async editable(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<string> {
    const id = await this.project(client, s, access, ticket);
    if (!(await this.mayEdit(client, s, access, ticket))) {
      throw new ForbiddenException(
        'Only the ticket’s team and project managers can change the plan.',
      );
    }
    await this.notCancelled(client, id);
    return id;
  }

  private async notCancelled(client: PoolClient, id: string): Promise<void> {
    const { rows } = await client.query<{ status: string }>(
      'SELECT status FROM work_items WHERE id = $1',
      [id],
    );
    if (rows[0]?.status === 'cancelled') {
      throw new ConflictException('This ticket was cancelled, so it can’t be changed.');
    }
  }

  /** Whether completing a subtask needs time (Admin, Time; off when nothing is saved). */
  private async timeRequired(client: PoolClient): Promise<boolean> {
    const { rows } = await client.query<{ on: boolean }>(
      'SELECT subtask_time_required AS on FROM time_settings LIMIT 1',
    );
    return rows[0]?.on ?? false;
  }

  async load(
    client: PoolClient,
    id: string,
    canEdit: boolean,
    canReopen = false,
  ): Promise<ProjectPlan> {
    const phases = await client.query<PhaseRow>(
      'SELECT id, name FROM project_phases WHERE work_item_id = $1 ORDER BY position, created_at, id',
      [id],
    );
    const subtasks = await client.query<SubtaskRow>(
      `SELECT st.id, st.phase_id, st.title, st.done_at, st.started_at, st.on_hold_at, u.id AS owner_id,
              u.display_name AS owner_name, st.owner_external,
              to_char(st.due_date, 'YYYY-MM-DD') AS due_date,
              to_char(st.due_time, 'HH24:MI') AS due_time,
              st.scheduled_start, st.scheduled_end, st.remind_minutes
       FROM project_subtasks st LEFT JOIN users u ON u.id = st.owner_user_id
       WHERE st.work_item_id = $1 ORDER BY st.position, st.created_at, st.id`,
      [id],
    );
    const byPhase = new Map<string, ProjectSubtaskView[]>();
    for (const r of subtasks.rows) {
      const list = byPhase.get(r.phase_id) ?? [];
      list.push({
        id: r.id,
        title: r.title,
        done: r.done_at !== null,
        started: r.started_at !== null,
        onHold: r.on_hold_at !== null && r.done_at === null,
        doneAt: r.done_at?.toISOString() ?? null,
        owner: r.owner_id && r.owner_name ? { id: r.owner_id, displayName: r.owner_name } : null,
        ownerExternal: r.owner_external,
        dueDate: r.due_date,
        dueTime: r.due_time,
        scheduledStart: r.scheduled_start?.toISOString() ?? null,
        scheduledEnd: r.scheduled_end?.toISOString() ?? null,
        remindMinutes: r.remind_minutes,
      });
      byPhase.set(r.phase_id, list);
    }
    let done = 0;
    let total = 0;
    const out: ProjectPhaseView[] = phases.rows.map((p) => {
      const list = byPhase.get(p.id) ?? [];
      const d = list.filter((t) => t.done).length;
      done += d;
      total += list.length;
      return {
        id: p.id,
        name: p.name,
        subtasks: list,
        done: d,
        total: list.length,
        complete: list.length > 0 && d === list.length,
      };
    });
    return {
      phases: out,
      done,
      total,
      percent: total === 0 ? 0 : Math.round((done / total) * 100),
      canEdit,
      canReopen,
      canBill: canReopen,
      timeRequired: await this.timeRequired(client),
    };
  }

  // ---- Templates ----

  private templateSummary(
    r: {
      id: string;
      name: string;
      phases: unknown;
      created_by_user_id: string | null;
      created_by_name: string | null;
      created_at: Date;
    },
    s: ActiveSession,
    access: Access,
  ): ProjectTemplateSummary {
    const phases = Array.isArray(r.phases) ? (r.phases as { subtasks?: unknown[] }[]) : [];
    return {
      id: r.id,
      name: r.name,
      phaseCount: phases.length,
      subtaskCount: phases.reduce((n, p) => n + (p.subtasks?.length ?? 0), 0),
      createdByName: r.created_by_name,
      createdAt: r.created_at.toISOString(),
      canDelete: access.projects || r.created_by_user_id === s.userId,
    };
  }

  /** All saved templates, shared by the whole organisation. */
  listTemplates(s: ActiveSession, access: Access): Promise<ProjectTemplateSummary[]> {
    return this.run(s, async (client) => {
      const { rows } = await client.query(
        `SELECT t.id, t.name, t.phases, t.created_by_user_id, u.display_name AS created_by_name,
                t.created_at
         FROM project_templates t LEFT JOIN users u ON u.id = t.created_by_user_id
         ORDER BY t.name`,
      );
      return rows.map((r) => this.templateSummary(r, s, access));
    });
  }

  /** Saves the ticket's phases and subtasks (names, order, due offsets) under a name. */
  async saveTemplate(
    s: ActiveSession,
    access: Access,
    ticket: string,
    name: string,
  ): Promise<ProjectTemplateDetail> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      const phases = await snapshotPlan(client, id);
      let row;
      try {
        row = await client.query<{ id: string }>(
          `INSERT INTO project_templates (organisation_id, name, phases, created_by_user_id)
           VALUES ($1, $2, $3::jsonb, $4) RETURNING id`,
          [s.organisationId, name.trim(), JSON.stringify(phases), s.userId],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new ConflictException('A template with that name already exists.');
        }
        throw error;
      }
      await recordAudit(client, s.organisationId, {
        action: 'project_template.saved',
        ...actorOf(s),
        details: { templateId: row.rows[0]!.id, name: name.trim(), phases: phases.length },
      });
      return this.templateDetail(client, s, access, row.rows[0]!.id);
    });
  }

  private async templateDetail(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    templateId: string,
  ): Promise<ProjectTemplateDetail> {
    const { rows } = await client.query(
      `SELECT t.id, t.name, t.phases, t.created_by_user_id, u.display_name AS created_by_name,
              t.created_at
       FROM project_templates t LEFT JOIN users u ON u.id = t.created_by_user_id
       WHERE t.id = $1`,
      [templateId],
    );
    if (!rows[0]) throw new NotFoundException('That template does not exist.');
    return { ...this.templateSummary(rows[0], s, access), phases: readPhases(rows[0].phases) };
  }

  /** Adds the template's phases at the end of the plan; due offsets count from today. */
  async applyTemplate(
    s: ActiveSession,
    access: Access,
    ticket: string,
    templateId: string,
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      const template = await this.templateDetail(client, s, access, templateId);
      const added = await addTemplatePhases(client, s.organisationId, id, template.phases);
      await this.log(
        client,
        s,
        id,
        `Applied the template “${template.name}” (${added.phases} phase${added.phases === 1 ? '' : 's'}, ${added.subtasks} subtask${added.subtasks === 1 ? '' : 's'})`,
      );
      return this.load(client, id, true, access.projects);
    });
  }

  /** Project roles, or whoever saved it, can delete a template. */
  async deleteTemplate(s: ActiveSession, access: Access, templateId: string): Promise<void> {
    await this.run(s, async (client) => {
      const { rows } = await client.query<{ name: string; created_by_user_id: string | null }>(
        'SELECT name, created_by_user_id FROM project_templates WHERE id = $1 FOR UPDATE',
        [templateId],
      );
      const t = rows[0];
      if (!t) throw new NotFoundException('That template does not exist.');
      if (!access.projects && t.created_by_user_id !== s.userId) {
        throw new ForbiddenException(NO_PERMISSION);
      }
      await client.query('DELETE FROM project_templates WHERE id = $1', [templateId]);
      await recordAudit(client, s.organisationId, {
        action: 'project_template.deleted',
        ...actorOf(s),
        details: { templateId, name: t.name },
      });
    });
  }

  get(s: ActiveSession, access: Access, ticket: string): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      return this.load(client, id, await this.mayEdit(client, s, access, ticket), access.projects);
    });
  }

  private async log(client: PoolClient, s: ActiveSession, id: string, text: string): Promise<void> {
    await recordChanges(client, s.organisationId, id, s.userId, [
      { change: 'plan', from: null, to: text },
    ]);
    await client.query('UPDATE work_items SET updated_at = now() WHERE id = $1', [id]);
  }

  private async phaseOf(client: PoolClient, id: string, phaseId: string): Promise<PhaseRow> {
    const { rows } = await client.query<PhaseRow>(
      'SELECT id, name FROM project_phases WHERE id = $1 AND work_item_id = $2',
      [phaseId, id],
    );
    if (!rows[0]) throw new NotFoundException('That phase does not exist.');
    return rows[0];
  }

  async addPhase(
    s: ActiveSession,
    access: Access,
    ticket: string,
    name: string,
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      await client.query(
        `INSERT INTO project_phases (organisation_id, work_item_id, name, position)
         VALUES ($1, $2, $3, COALESCE((SELECT max(position) + 1 FROM project_phases
                                       WHERE work_item_id = $2), 0))`,
        [s.organisationId, id, name.trim()],
      );
      await this.log(client, s, id, `Added the phase “${name.trim()}”`);
      return this.load(client, id, true, access.projects);
    });
  }

  async renamePhase(
    s: ActiveSession,
    access: Access,
    ticket: string,
    phaseId: string,
    name: string,
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      const before = await this.phaseOf(client, id, phaseId);
      if (before.name !== name.trim()) {
        await client.query('UPDATE project_phases SET name = $2 WHERE id = $1', [
          phaseId,
          name.trim(),
        ]);
        await this.log(client, s, id, `Renamed the phase “${before.name}” to “${name.trim()}”`);
      }
      return this.load(client, id, true, access.projects);
    });
  }

  async removePhase(
    s: ActiveSession,
    access: Access,
    ticket: string,
    phaseId: string,
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      await client.query('SELECT 1 FROM project_phases WHERE id = $1 FOR UPDATE', [phaseId]);
      const before = await this.phaseOf(client, id, phaseId);
      const finished = await client.query(
        'SELECT 1 FROM project_subtasks WHERE phase_id = $1 AND done_at IS NOT NULL LIMIT 1',
        [phaseId],
      );
      if (finished.rowCount) {
        throw new ConflictException(
          'This phase has completed subtasks, so it can’t be removed. Reopen them first.',
        );
      }
      const gone = await client.query('DELETE FROM project_subtasks WHERE phase_id = $1', [
        phaseId,
      ]);
      await client.query('DELETE FROM project_phases WHERE id = $1', [phaseId]);
      const n = gone.rowCount ?? 0;
      await this.log(
        client,
        s,
        id,
        `Removed the phase “${before.name}”${n ? ` and its ${n} subtask${n === 1 ? '' : 's'}` : ''}`,
      );
      return this.load(client, id, true, access.projects);
    });
  }

  async reorderPhases(
    s: ActiveSession,
    access: Access,
    ticket: string,
    order: string[],
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM project_phases WHERE work_item_id = $1 FOR UPDATE',
        [id],
      );
      this.sameSet(
        rows.map((r) => r.id),
        order,
      );
      await client.query(
        `UPDATE project_phases p SET position = o.n
         FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE p.id = o.id`,
        [order],
      );
      await this.log(client, s, id, 'Reordered the phases');
      return this.load(client, id, true, access.projects);
    });
  }

  private sameSet(have: string[], given: string[]): void {
    if (
      have.length !== given.length ||
      new Set(given).size !== given.length ||
      !given.every((g) => have.includes(g))
    ) {
      throw new ConflictException('The list changed meanwhile. Reload and try again.');
    }
  }

  /** Checks an owner choice: an agent who works tickets, or an outside name, never both. */
  private async checkOwner(
    client: PoolClient,
    ticketId: string,
    fields: SubtaskFields,
  ): Promise<{ userId: string | null; external: string | null; name: string | null }> {
    const external = fields.ownerExternal?.trim() || null;
    const userId = fields.ownerUserId ?? null;
    if (userId && external) {
      throw new BadRequestException('Choose an agent or type an outside name, not both.');
    }
    if (!userId) return { userId: null, external, name: null };
    const [person] = await ticketWorkers(client, [userId], ticketId);
    if (!person) {
      throw new BadRequestException('That person can’t be given work on tickets.');
    }
    return { userId, external: null, name: person.displayName };
  }

  private checkDue(fields: SubtaskFields): void {
    if (fields.dueTime && !fields.dueDate) {
      throw new BadRequestException('A due time needs a due date.');
    }
  }

  async addSubtask(
    s: ActiveSession,
    access: Access,
    ticket: string,
    phaseId: string,
    input: AddSubtaskRequest,
  ): Promise<ProjectPlan> {
    this.checkDue(input);
    let notify: { id: string; to: string; reference: string; subject: string } | null = null;
    const plan = await this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      await this.phaseOf(client, id, phaseId);
      const owner = await this.checkOwner(client, id, input);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO project_subtasks (organisation_id, work_item_id, phase_id, title, position,
                                       owner_user_id, owner_external, due_date, due_time)
         VALUES ($1, $2, $3, $4, COALESCE((SELECT max(position) + 1 FROM project_subtasks
                                           WHERE phase_id = $3), 0), $5, $6, $7, $8)
         RETURNING id`,
        [
          s.organisationId,
          id,
          phaseId,
          input.title.trim(),
          owner.userId,
          owner.external,
          input.dueDate ?? null,
          input.dueTime ?? null,
        ],
      );
      void rows;
      await this.log(
        client,
        s,
        id,
        `Added the subtask “${input.title.trim()}”${owner.name ? ` for ${owner.name}` : ''}${
          owner.external ? ` for ${owner.external}` : ''
        }`,
      );
      if (owner.userId && owner.userId !== s.userId) {
        const view = await this.tickets.load(client, id, false);
        notify = { id, to: owner.userId, reference: view.reference, subject: view.subject };
      }
      return this.load(client, id, true, access.projects);
    });
    await this.tell(s, notify, input.title.trim());
    return plan;
  }

  private async tell(
    s: ActiveSession,
    n: { id: string; to: string; reference: string; subject: string } | null,
    title: string,
  ): Promise<void> {
    if (!n) return;
    try {
      const who = await this.tickets.nameOf(s, s.realUserId);
      await this.notifications.notify([
        {
          organisationId: s.organisationId,
          userId: n.to,
          kind: 'assigned',
          ticketId: n.id,
          ticketReference: n.reference,
          title: `Project subtask for you: ${n.reference}`,
          body: `${who} gave you “${title}” on “${n.subject}”.`,
        },
      ]);
    } catch {
      // The change is saved; a problem telling people never fails it.
    }
  }

  private async subtaskOf(
    client: PoolClient,
    id: string,
    subtaskId: string,
  ): Promise<SubtaskRow & { phase_name: string }> {
    const { rows } = await client.query<SubtaskRow & { phase_name: string }>(
      `SELECT st.id, st.phase_id, st.title, st.done_at, st.started_at, st.on_hold_at, st.owner_user_id AS owner_id,
              NULL AS owner_name, st.owner_external,
              to_char(st.due_date, 'YYYY-MM-DD') AS due_date,
              to_char(st.due_time, 'HH24:MI') AS due_time,
              st.scheduled_start, st.scheduled_end, st.remind_minutes, p.name AS phase_name
       FROM project_subtasks st JOIN project_phases p ON p.id = st.phase_id
       WHERE st.id = $1 AND st.work_item_id = $2 FOR UPDATE OF st`,
      [subtaskId, id],
    );
    if (!rows[0]) throw new NotFoundException('That subtask does not exist.');
    return rows[0];
  }

  async updateSubtask(
    s: ActiveSession,
    access: Access,
    ticket: string,
    subtaskId: string,
    input: UpdateSubtaskRequest,
  ): Promise<ProjectPlan> {
    let notify: { id: string; to: string; reference: string; subject: string } | null = null;
    let title = '';
    const plan = await this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      await this.notCancelled(client, id);
      const before = await this.subtaskOf(client, id, subtaskId);
      const editor = await this.mayEdit(client, s, access, ticket);
      // A subtask's own agent may move it between Not started, In progress and On hold.
      const onlyStarted =
        (input.started !== undefined || input.onHold !== undefined) &&
        Object.keys(input).every((k) => k === 'started' || k === 'onHold') &&
        before.owner_id === s.userId;
      if (!editor && !onlyStarted) {
        throw new ForbiddenException(
          'Only the ticket’s team and project managers can change the plan.',
        );
      }
      this.notCompleted(before);
      title = before.title;
      const sets: string[] = [];
      const params: unknown[] = [subtaskId];
      const set = (column: string, value: unknown) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };
      const notes: string[] = [];
      if (input.title !== undefined && input.title.trim() !== before.title) {
        set('title', input.title.trim());
        notes.push(`Renamed the subtask “${before.title}” to “${input.title.trim()}”`);
        title = input.title.trim();
      }
      if (input.ownerUserId !== undefined || input.ownerExternal !== undefined) {
        const wanted = {
          ownerUserId: input.ownerUserId === undefined ? before.owner_id : input.ownerUserId,
          ownerExternal:
            input.ownerExternal === undefined ? before.owner_external : input.ownerExternal,
        };
        // Resaving the same owner (even one disabled since) isn't checked again.
        const owner =
          wanted.ownerUserId === before.owner_id &&
          (wanted.ownerExternal?.trim() || null) === before.owner_external
            ? { userId: before.owner_id, external: before.owner_external, name: null }
            : await this.checkOwner(client, id, wanted);
        if (owner.userId !== before.owner_id || owner.external !== before.owner_external) {
          set('owner_user_id', owner.userId);
          set('owner_external', owner.external);
          // Booked time belongs to the person who booked it.
          sets.push(
            'scheduled_start = NULL',
            'scheduled_end = NULL',
            'remind_minutes = NULL',
            'reminded_for = NULL',
          );
          notes.push(
            `Gave the subtask “${title || before.title}” to ${owner.name ?? owner.external ?? 'no one'}`,
          );
          if (owner.userId && owner.userId !== s.userId) {
            const view = await this.tickets.load(client, id, false);
            notify = { id, to: owner.userId, reference: view.reference, subject: view.subject };
          }
        }
      }
      const dueDate = input.dueDate === undefined ? before.due_date : input.dueDate;
      const dueTime =
        input.dueTime === undefined
          ? input.dueDate === null
            ? null
            : before.due_time
          : input.dueTime;
      if (input.dueDate !== undefined || input.dueTime !== undefined) {
        this.checkDue({ dueDate, dueTime });
        if (dueDate !== before.due_date || dueTime !== before.due_time) {
          set('due_date', dueDate);
          set('due_time', dueTime);
          notes.push(`Changed the due date of “${before.title}”`);
        }
      }
      if (input.started !== undefined && input.started !== (before.started_at !== null)) {
        sets.push(input.started ? 'started_at = now()' : 'started_at = NULL');
        notes.push(
          input.started
            ? `Started the subtask “${before.title}”`
            : `Moved the subtask “${before.title}” back to not started`,
        );
      }
      if (input.onHold !== undefined && input.onHold !== (before.on_hold_at !== null)) {
        sets.push(input.onHold ? 'on_hold_at = now()' : 'on_hold_at = NULL');
        notes.push(
          input.onHold
            ? `Put the subtask “${before.title}” on hold`
            : `Took the subtask “${before.title}” off hold`,
        );
      }
      if (input.phaseId !== undefined && input.phaseId !== before.phase_id) {
        const target = await this.phaseOf(client, id, input.phaseId);
        set('phase_id', target.id);
        sets.push(
          `position = COALESCE((SELECT max(position) + 1 FROM project_subtasks WHERE phase_id = $${params.length}), 0)`,
        );
        notes.push(`Moved the subtask “${before.title}” to “${target.name}”`);
      }
      if (sets.length) {
        sets.push('updated_at = now()');
        await client.query(`UPDATE project_subtasks SET ${sets.join(', ')} WHERE id = $1`, params);
        for (const n of notes) await this.log(client, s, id, n);
      }
      return this.load(client, id, editor, access.projects);
    });
    await this.tell(s, notify, title);
    return plan;
  }

  async removeSubtask(
    s: ActiveSession,
    access: Access,
    ticket: string,
    subtaskId: string,
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      const before = await this.subtaskOf(client, id, subtaskId);
      this.notCompleted(before);
      await client.query('DELETE FROM project_subtasks WHERE id = $1', [subtaskId]);
      await this.log(client, s, id, `Removed the subtask “${before.title}”`);
      return this.load(client, id, true, access.projects);
    });
  }

  async reorderSubtasks(
    s: ActiveSession,
    access: Access,
    ticket: string,
    phaseId: string,
    order: string[],
  ): Promise<ProjectPlan> {
    return this.run(s, async (client) => {
      const id = await this.editable(client, s, access, ticket);
      await this.phaseOf(client, id, phaseId);
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM project_subtasks WHERE phase_id = $1 FOR UPDATE',
        [phaseId],
      );
      this.sameSet(
        rows.map((r) => r.id),
        order,
      );
      await client.query(
        `UPDATE project_subtasks st SET position = o.n
         FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE st.id = o.id`,
        [order],
      );
      return this.load(client, id, true, access.projects);
    });
  }

  /**
   * The owner books their own time for a subtask (it then shows on their calendar) and may
   * ask for a reminder before it starts. Only an agent owner books, and only for themselves.
   */
  async book(
    s: ActiveSession,
    access: Access,
    ticket: string,
    subtaskId: string,
    input: BookSubtaskRequest,
  ): Promise<ProjectPlan> {
    const b = input.booking;
    if (b) {
      const start = Date.parse(b.start);
      const end = Date.parse(b.end);
      if (!(end > start) || end - start > 24 * 3_600_000) {
        throw new BadRequestException('The booked time must end after it starts, within a day.');
      }
      if (b.remindMinutes !== null && (b.remindMinutes < 0 || b.remindMinutes > 10080)) {
        throw new BadRequestException('Remind between 0 minutes and a week before.');
      }
    }
    return this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      await this.notCancelled(client, id);
      const before = await this.subtaskOf(client, id, subtaskId);
      this.notCompleted(before);
      if (before.owner_id !== s.userId) {
        throw new ForbiddenException(
          before.owner_id ? 'Only the subtask’s owner can book time for it.' : NO_PERMISSION,
        );
      }
      await client.query(
        `UPDATE project_subtasks SET scheduled_start = $2, scheduled_end = $3, remind_minutes = $4,
                reminded_for = NULL, updated_at = now() WHERE id = $1`,
        [subtaskId, b?.start ?? null, b?.end ?? null, b?.remindMinutes ?? null],
      );
      await this.log(
        client,
        s,
        id,
        b
          ? `Booked time for the subtask “${before.title}”`
          : `Removed the booked time for the subtask “${before.title}”`,
      );
      return this.load(client, id, await this.mayEdit(client, s, access, ticket), access.projects);
    });
  }

  /**
   * The project's time for internal accounting: every time entry on
   * the ticket with its phase, subtask and completion note, as CSV or a PDF with the totals on
   * top. Project roles only; exporting is recorded. Not for customers.
   */
  async billing(
    s: ActiveSession,
    access: Access,
    ticket: string,
    format: 'csv' | 'pdf',
  ): Promise<{ body: Buffer | string; filename: string; contentType: string }> {
    const refuse = () =>
      new ForbiddenException('Only managers and project managers can export billing.');
    if (!access.projects) throw refuse();
    const data = await this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      if (!(await this.mayDoOn(client, access, 'open', id))) throw refuse();
      const view = await this.tickets.load(client, id, false);
      const { rows } = await client.query<BillingRow>(
        `SELECT to_char(e.started_at AT TIME ZONE o.time_zone, 'YYYY-MM-DD') AS date,
                to_char(e.started_at AT TIME ZONE o.time_zone, 'HH24:MI') AS start,
                CASE WHEN (e.ended_at AT TIME ZONE o.time_zone)::date
                          = (e.started_at AT TIME ZONE o.time_zone)::date
                     THEN to_char(e.ended_at AT TIME ZONE o.time_zone, 'HH24:MI')
                     ELSE to_char(e.ended_at AT TIME ZONE o.time_zone, 'YYYY-MM-DD HH24:MI') END AS "end",
                e.duration_minutes AS minutes, e.billable, e.on_site AS "onSite",
                CASE WHEN st.owner_external IS NOT NULL THEN ''
                     ELSE COALESCE(ou.display_name, u.display_name) END AS agent,
                u.display_name AS "loggedBy", COALESCE(p.name, '') AS phase,
                COALESCE(st.title, '') AS subtask, COALESCE(st.owner_external, '') AS "thirdParty",
                CASE WHEN m.project_subtask_id IS NOT NULL
                     THEN regexp_replace(m.body, '^[^\n]*\n\n', '')
                     ELSE COALESCE(NULLIF(e.note, ''), m.body, '') END AS note
         FROM time_entries e
         JOIN organisations o ON o.id = e.organisation_id
         JOIN users u ON u.id = e.user_id
         LEFT JOIN messages m ON m.id = e.message_id
         LEFT JOIN project_subtasks st ON st.id = m.project_subtask_id
         LEFT JOIN users ou ON ou.id = st.owner_user_id
         LEFT JOIN project_phases p ON p.id = st.phase_id
         WHERE e.work_item_id = $1
         ORDER BY e.started_at, u.display_name`,
        [id],
      );
      await recordAudit(client, s.organisationId, {
        action: 'ticket.billing_exported',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { reference: view.reference, format },
      });
      const zone = await client.query<{ time_zone: string }>(
        'SELECT time_zone FROM organisations WHERE id = $1',
        [s.organisationId],
      );
      return { view, rows, timeZone: zone.rows[0]?.time_zone ?? this.config.timeZone };
    });
    const input: BillingInput = {
      reference: data.view.reference,
      subject: data.view.subject,
      company: data.view.company?.name ?? 'No company',
      generatedAt: new Date(),
      timeZone: data.timeZone,
      rows: data.rows,
    };
    const base = `${data.view.reference}-billing`;
    return format === 'csv'
      ? {
          body: toBillingCsv(input),
          filename: `${base}.csv`,
          contentType: 'text/csv; charset=utf-8',
        }
      : {
          body: await buildBillingPdf(input),
          filename: `${base}.pdf`,
          contentType: 'application/pdf',
        };
  }

  /** The progress report as a PDF. It holds customer details, so exporting it is recorded. */
  async report(
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<{ pdf: Buffer; filename: string }> {
    const input = await this.run(s, async (client) => {
      const id = await this.project(client, s, access, ticket);
      const view = await this.tickets.load(client, id, false);
      const plan = await this.load(client, id, false);
      await recordAudit(client, s.organisationId, {
        action: 'ticket.report_exported',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { reference: view.reference },
      });
      const theme = await client.query<{ accent: string | null }>(
        'SELECT accent FROM theme_settings',
      );
      return { view, plan, accent: theme.rows[0]?.accent ?? null };
    });
    const { view, plan, accent } = input;
    const pdf = await buildPlanReport({
      reference: view.reference,
      subject: view.subject,
      company: view.company?.name ?? null,
      status: view.status.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
      assignee: view.assignee?.displayName ?? null,
      dueAt: view.dueAt ? new Date(view.dueAt) : null,
      timeZone: this.config.timeZone,
      generatedAt: new Date(),
      plan,
      accent,
    });
    return { pdf, filename: `${view.reference}-progress-report.pdf` };
  }

  /**
   * Subtasks an agent owns on open project tickets, for their Tasks page. Looking at a
   * colleague's is recorded, like their other tasks.
   */
  subtasksOf(s: ActiveSession, access: Access, userId: string): Promise<MyProjectSubtask[]> {
    return this.run(s, async (client) => {
      // A colleague's project subtasks only show on tickets the viewer may see.
      const params: unknown[] = [userId];
      const maySee = userId === s.userId ? 'TRUE' : kindCondition(access, 'see', params);
      if (userId !== s.userId) {
        await recordAudit(client, s.organisationId, {
          action: 'tasks.viewed',
          ...actorOf(s),
          targetType: 'user',
          targetId: userId,
          details: { via: 'project subtasks' },
        });
      }
      const { rows } = await client.query<{
        id: string;
        title: string;
        done_at: Date | null;
        due_date: string | null;
        due_time: string | null;
        scheduled_start: Date | null;
        scheduled_end: Date | null;
        phase: string;
        prefix: 'T' | 'K';
        number: number;
        subject: string;
      }>(
        `SELECT st.id, st.title, st.done_at, to_char(st.due_date, 'YYYY-MM-DD') AS due_date,
                to_char(st.due_time, 'HH24:MI') AS due_time, st.scheduled_start,
                st.scheduled_end, p.name AS phase, ref.prefix, ref.number, w.subject
         FROM project_subtasks st
         JOIN project_phases p ON p.id = st.phase_id
         JOIN work_items w ON w.id = st.work_item_id
         JOIN work_item_references ref ON ref.work_item_id = w.id AND ref.is_current
         WHERE st.owner_user_id = $1 AND ${maySee}
           AND w.status NOT IN ('resolved', 'closed_no_response', 'merged', 'cancelled')
           AND (st.done_at IS NULL OR st.done_at > now() - interval '1 day')
         ORDER BY st.due_date NULLS LAST, st.due_time NULLS LAST, st.created_at, st.id
         LIMIT 500`,
        params,
      );
      return rows.map((r) => ({
        id: r.id,
        title: r.title,
        done: r.done_at !== null,
        dueDate: r.due_date,
        dueTime: r.due_time,
        scheduledStart: r.scheduled_start?.toISOString() ?? null,
        scheduledEnd: r.scheduled_end?.toISOString() ?? null,
        phase: r.phase,
        ticket: {
          reference: formatReference({ prefix: r.prefix, number: r.number }),
          subject: r.subject,
        },
      }));
    });
  }
}
