import { PermissionGuard, RequirePermission } from '../access/access.guard';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { AgentOption, PersonalTaskView } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { actorOf, recordAudit } from '../audit/audit';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

const title = z.string().trim().min(1).max(200);
const dueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)))
  .nullable();
const dueTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  .nullable();
const remindAt = z.string().datetime({ offset: true }).nullable();
const createBody = z
  .object({
    title,
    dueDate: dueDate.optional(),
    dueTime: dueTime.optional(),
    remindAt: remindAt.optional(),
  })
  .refine((b) => !b.dueTime || b.dueDate);
const updateBody = z
  .object({
    title: title.optional(),
    dueDate: dueDate.optional(),
    dueTime: dueTime.optional(),
    remindAt: remindAt.optional(),
    done: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0);
const id = z.string().uuid();

/**
 * $TZ is the organisation's time zone, as a parameter placeholder. A done task is archived once
 * the day it was ticked has ended there.
 */
const columns = (tz: string) => `id, title, to_char(due_date, 'YYYY-MM-DD') AS "dueDate",
  to_char(due_time, 'HH24:MI') AS "dueTime",
  done_at AS "doneAt", remind_at AS "remindAt", created_at AS "createdAt",
  (done_at IS NOT NULL
    AND done_at < (date_trunc('day', now() AT TIME ZONE ${tz}) AT TIME ZONE ${tz})) AS archived`;

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const NOT_FOUND = 'That task does not exist.';
const BAD_TASK = 'A task needs a title of up to 200 characters, and a valid due date if any.';

/**
 * The signed-in person's own to-do list. Only they can change it; colleagues can read it through
 * ColleagueTasksController.
 */
@Controller('my-tasks')
@UseGuards(SignedInGuard)
export class PersonalTasksController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Still to do first (newest at the top), then done ones (most recently ticked first). */
  @Get()
  list(@CurrentSession() s: ActiveSession): Promise<PersonalTaskView[]> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<PersonalTaskView>(
        `SELECT ${columns('$2')} FROM personal_tasks WHERE user_id = $1
         ORDER BY done_at IS NOT NULL, done_at DESC, created_at DESC
         LIMIT 500`,
        [s.userId, this.config.timeZone],
      );
      return rows;
    });
  }

  @Post()
  create(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<PersonalTaskView> {
    const input = parse(createBody, body, BAD_TASK);
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<PersonalTaskView>(
        `INSERT INTO personal_tasks (organisation_id, user_id, title, due_date, due_time, remind_at)
         VALUES ($1, $2, $3, $4, $7, $6) RETURNING ${columns('$5')}`,
        [
          s.organisationId,
          s.userId,
          input.title,
          input.dueDate ?? null,
          this.config.timeZone,
          input.remindAt ?? null,
          input.dueTime ?? null,
        ],
      );
      return rows[0]!;
    });
  }

  @Patch(':id')
  update(
    @CurrentSession() s: ActiveSession,
    @Param('id') taskId: string,
    @Body() body: unknown,
  ): Promise<PersonalTaskView> {
    const key = parse(id, taskId, NOT_FOUND);
    const input = parse(updateBody, body, BAD_TASK);
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      // A time without a day is refused by the database; say so plainly instead of failing.
      const { rows } = await client
        .query<PersonalTaskView>(
          `UPDATE personal_tasks SET
           title = COALESCE($3, title),
           due_date = CASE WHEN $4::boolean THEN $5::date ELSE due_date END,
           due_time = CASE WHEN $4::boolean AND $5::date IS NULL THEN NULL
                           WHEN $10::boolean THEN $11::time ELSE due_time END,
           remind_at = CASE WHEN $8::boolean THEN $9::timestamptz ELSE remind_at END,
           done_at = CASE WHEN $6::boolean IS NULL THEN done_at
                          WHEN $6 THEN COALESCE(done_at, now()) ELSE NULL END,
           updated_at = now()
         WHERE id = $1 AND user_id = $2
         RETURNING ${columns('$7')}`,
          [
            key,
            s.userId,
            input.title ?? null,
            input.dueDate !== undefined,
            input.dueDate ?? null,
            input.done ?? null,
            this.config.timeZone,
            input.remindAt !== undefined,
            input.remindAt ?? null,
            input.dueTime !== undefined,
            input.dueTime ?? null,
          ],
        )
        .catch(async (e: { code?: string }) => {
          if (e.code !== '23514') throw e;
          throw new BadRequestException(BAD_TASK);
        });
      if (!rows[0]) throw new NotFoundException(NOT_FOUND);
      return rows[0];
    });
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentSession() s: ActiveSession, @Param('id') taskId: string): Promise<void> {
    const key = parse(id, taskId, NOT_FOUND);
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rowCount } = await client.query(
        'DELETE FROM personal_tasks WHERE id = $1 AND user_id = $2',
        [key, s.userId],
      );
      if (!rowCount) throw new NotFoundException(NOT_FOUND);
    });
  }
}

/**
 * Tasks are work, so, like tickets, everyone who works tickets can see a colleague's list
 * (read-only: only the owner changes it).
 */
@Controller('colleagues')
@UseGuards(SignedInGuard, PermissionGuard)
export class ColleagueTasksController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Active people who work tickets (everyone who holds a place or a role), for the picker. */
  @Get()
  @RequirePermission('tickets.work', 'anywhere')
  people(@CurrentSession() s: ActiveSession): Promise<AgentOption[]> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<AgentOption>(
        `SELECT u.id, u.display_name AS "displayName" FROM users u
         WHERE u.status = 'active'
           AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
                OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id))
         ORDER BY u.display_name`,
      );
      return rows;
    });
  }

  @Get(':id/tasks')
  @RequirePermission('tickets.work', 'anywhere')
  tasks(
    @CurrentSession() s: ActiveSession,
    @Param('id') userId: string,
  ): Promise<PersonalTaskView[]> {
    const key = parse(id, userId, 'That person does not exist.');
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const person = await client.query<{ displayName: string }>(
        `SELECT u.display_name AS "displayName" FROM users u
         WHERE u.id = $1 AND u.status = 'active'
           AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
                OR EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id))`,
        [key],
      );
      if (!person.rows[0]) throw new NotFoundException('That person does not exist.');
      // Task titles are free text and can hold personal details, so reading a list is recorded.
      await recordAudit(client, s.organisationId, {
        action: 'tasks.viewed',
        ...actorOf(s),
        targetType: 'user',
        targetId: key,
      });
      const { rows } = await client.query<PersonalTaskView>(
        `SELECT ${columns('$2')} FROM personal_tasks WHERE user_id = $1
         ORDER BY done_at IS NOT NULL, done_at DESC, created_at DESC
         LIMIT 500`,
        [key, this.config.timeZone],
      );
      return rows;
    });
  }
}
