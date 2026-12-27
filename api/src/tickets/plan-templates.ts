import { BadRequestException } from '@nestjs/common';
import type { ProjectTemplatePhase } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { organisationToday } from '../timesheets/config';

/**
 * Phase templates: a template keeps phase and subtask
 * names, their order and an optional "due N days after start". It never keeps owners, real
 * dates, booked time or completion. "Start" is the day the template is applied (the day a
 * ticket is created, when it is chosen there), in the organisation's time zone.
 */

const MAX_PHASES = 50;
const MAX_SUBTASKS_PER_PHASE = 200;
const MAX_SUBTASKS = 1000;
const MAX_DUE_DAYS = 3650;
/** The most phases a plan can hold (the reorder request takes at most this many). */
const MAX_PLAN_PHASES = 500;

/** What is stored; read back through this so a damaged row can never make a bad plan. */
export const templatePhases = z
  .array(
    z.object({
      name: z.string().trim().min(1).max(100),
      subtasks: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(300),
            dueDays: z.number().int().min(0).max(MAX_DUE_DAYS).nullable(),
          }),
        )
        .max(MAX_SUBTASKS_PER_PHASE),
    }),
  )
  .min(1)
  .max(MAX_PHASES)
  .refine((p) => p.reduce((n, x) => n + x.subtasks.length, 0) <= MAX_SUBTASKS);

export function readPhases(stored: unknown): ProjectTemplatePhase[] {
  const parsed = templatePhases.safeParse(stored);
  if (!parsed.success) throw new BadRequestException('This template can’t be read.');
  return parsed.data;
}

/**
 * The ticket's plan as a template: names and order only. A due date becomes "N days after the
 * day the ticket was made" when it is on or after that day, and no date otherwise.
 */
export async function snapshotPlan(
  client: PoolClient,
  workItemId: string,
): Promise<ProjectTemplatePhase[]> {
  const phases = await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM project_phases WHERE work_item_id = $1 ORDER BY position, created_at, id',
    [workItemId],
  );
  const subtasks = await client.query<{ phase_id: string; title: string; due_days: number | null }>(
    `SELECT st.phase_id, st.title,
            CASE WHEN st.due_date IS NULL THEN NULL
                 ELSE st.due_date - (w.created_at AT TIME ZONE COALESCE(
                        (SELECT time_zone FROM organisations LIMIT 1), 'Africa/Johannesburg'))::date
            END AS due_days
     FROM project_subtasks st JOIN work_items w ON w.id = st.work_item_id
     WHERE st.work_item_id = $1 ORDER BY st.position, st.created_at, st.id`,
    [workItemId],
  );
  const out: ProjectTemplatePhase[] = phases.rows.map((p) => ({
    name: p.name,
    subtasks: subtasks.rows
      .filter((t) => t.phase_id === p.id)
      .map((t) => ({
        title: t.title,
        dueDays:
          t.due_days !== null && t.due_days >= 0 && t.due_days <= MAX_DUE_DAYS ? t.due_days : null,
      })),
  }));
  if (out.length === 0) throw new BadRequestException('Add a phase to the plan first.');
  const checked = templatePhases.safeParse(out);
  if (!checked.success) {
    throw new BadRequestException(
      `A template can hold up to ${MAX_PHASES} phases, ${MAX_SUBTASKS_PER_PHASE} subtasks in a phase and ${MAX_SUBTASKS} in all.`,
    );
  }
  return checked.data;
}

/** Adds the template's phases and subtasks at the end of the ticket's plan. */
export async function addTemplatePhases(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  phases: ProjectTemplatePhase[],
): Promise<{ phases: number; subtasks: number }> {
  const existing = await client.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM project_phases WHERE work_item_id = $1',
    [workItemId],
  );
  if (existing.rows[0]!.n + phases.length > MAX_PLAN_PHASES) {
    throw new BadRequestException(`A plan can hold up to ${MAX_PLAN_PHASES} phases.`);
  }
  const today = await organisationToday(client);
  const start = await client.query<{ next: number }>(
    `SELECT COALESCE(max(position) + 1, 0) AS next FROM project_phases WHERE work_item_id = $1`,
    [workItemId],
  );
  let position = Number(start.rows[0]!.next);
  let subtasks = 0;
  for (const phase of phases) {
    const made = await client.query<{ id: string }>(
      `INSERT INTO project_phases (organisation_id, work_item_id, name, position)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [organisationId, workItemId, phase.name, position++],
    );
    const phaseId = made.rows[0]!.id;
    let at = 0;
    for (const t of phase.subtasks) {
      await client.query(
        `INSERT INTO project_subtasks (organisation_id, work_item_id, phase_id, title, position,
                                       due_date)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::int IS NULL THEN NULL
                                          ELSE $7::date + $6::int END)`,
        [organisationId, workItemId, phaseId, t.title, at++, t.dueDays, today],
      );
      subtasks++;
    }
  }
  return { phases: phases.length, subtasks };
}
