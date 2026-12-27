import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type {
  MyProjectSubtask,
  ProjectPlan,
  ProjectTemplateDetail,
  ProjectTemplateSummary,
} from '@supportmain/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { PlanService } from './plan.service';

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const uuid = z.string().uuid();
const name = z.object({ name: z.string().trim().min(1).max(100) }).strict();
const templateName = z.object({ name: z.string().trim().min(1).max(100) }).strict();
const applyBody = z.object({ templateId: uuid }).strict();
const order = z.object({ order: z.array(uuid).max(500) }).strict();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const title = z.string().trim().min(1).max(300);
const outside = z.string().trim().min(1).max(100);
const when = z.string().datetime({ offset: true });

const addSubtask = z
  .object({
    title,
    ownerUserId: uuid.nullable().optional(),
    ownerExternal: outside.nullable().optional(),
    dueDate: day.nullable().optional(),
    dueTime: clock.nullable().optional(),
  })
  .strict();

const updateSubtask = z
  .object({
    title,
    ownerUserId: uuid.nullable(),
    ownerExternal: outside.nullable(),
    dueDate: day.nullable(),
    dueTime: clock.nullable(),
    phaseId: uuid,
    started: z.boolean(),
    onHold: z.boolean(),
  })
  .partial()
  .strict();

const completeBody = z
  .object({
    note: z.string().trim().min(1).max(5000),
    time: z
      .object({ minutes: z.number().int().min(1).max(1440), billable: z.boolean().optional() })
      .strict()
      .nullable()
      .optional(),
    phaseNote: z.string().trim().max(5000).nullable().optional(),
  })
  .strict();
const reopenBody = z.object({ reason: z.string().trim().min(1).max(2000) }).strict();

const book = z
  .object({
    booking: z
      .object({
        start: when,
        end: when,
        remindMinutes: z.number().int().min(0).max(10080).nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

/** A project ticket's plan: phases, subtasks, the owner's booked time and the PDF report. */
@Controller()
@UseGuards(SignedInGuard, PermissionGuard)
export class PlanController {
  constructor(private readonly plan: PlanService) {}

  /**
   * An agent's own subtasks across all project tickets, for the Tasks page: the signed-in
   * person's, or a colleague's with `userId` (read-only; recorded like looking at their tasks).
   */
  @Get('project-subtasks')
  @RequirePermission('tickets.work', 'anywhere')
  mine(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query('userId') userId?: string,
  ): Promise<MyProjectSubtask[]> {
    const who = userId === undefined ? s.userId : parse(uuid, userId, 'No such person.');
    return this.plan.subtasksOf(s, access, who);
  }

  /** Saved phase templates, shared by the whole organisation. */
  @Get('project-templates')
  @RequirePermission('tickets.work', 'anywhere')
  templates(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<ProjectTemplateSummary[]> {
    return this.plan.listTemplates(s, access);
  }

  @Delete('project-templates/:template')
  @HttpCode(204)
  @RequirePermission('tickets.work', 'anywhere')
  async deleteTemplate(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('template') template: string,
  ): Promise<void> {
    await this.plan.deleteTemplate(s, access, parse(uuid, template, 'No such template.'));
  }

  /** Saves this plan's phases and subtasks as a template. */
  @Post('tickets/:ticket/plan/templates')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  saveTemplate(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<ProjectTemplateDetail> {
    const { name: n } = parse(
      templateName,
      body,
      'Give the template a name of up to 100 characters.',
    );
    return this.plan.saveTemplate(s, access, ticket, n);
  }

  /** Adds a template's phases to the end of this plan. */
  @Post('tickets/:ticket/plan/apply-template')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  applyTemplate(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    const { templateId } = parse(applyBody, body, 'Choose a template.');
    return this.plan.applyTemplate(s, access, ticket, templateId);
  }

  @Get('tickets/:ticket/plan')
  @RequirePermission('tickets.work', 'anywhere')
  get(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<ProjectPlan> {
    return this.plan.get(s, access, ticket);
  }

  /** The progress report, always a download. */
  @Get('tickets/:ticket/plan/report')
  @RequirePermission('tickets.work', 'anywhere')
  async report(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Res() res: Response,
  ): Promise<void> {
    const { pdf, filename } = await this.plan.report(s, access, ticket);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(pdf);
  }

  /** Internal billing report (CSV), for project roles only. Always a download. */
  @Get('tickets/:ticket/plan/billing.:format')
  @RequirePermission('tickets.work', 'anywhere')
  async billing(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('format') format: string,
    @Res() res: Response,
  ): Promise<void> {
    if (format !== 'csv' && format !== 'pdf') throw new BadRequestException('Choose csv or pdf.');
    const file = await this.plan.billing(s, access, ticket, format);
    const length = Buffer.byteLength(file.body);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(length));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(file.body);
  }

  @Post('tickets/:ticket/plan/phases')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  addPhase(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    const { name: n } = parse(name, body, 'Give the phase a name of up to 100 characters.');
    return this.plan.addPhase(s, access, ticket, n);
  }

  @Put('tickets/:ticket/plan/phases/order')
  @RequirePermission('tickets.work', 'anywhere')
  reorderPhases(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    const { order: o } = parse(order, body, 'Give the phases in their new order.');
    return this.plan.reorderPhases(s, access, ticket, o);
  }

  @Patch('tickets/:ticket/plan/phases/:phase')
  @RequirePermission('tickets.work', 'anywhere')
  renamePhase(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('phase') phase: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    const { name: n } = parse(name, body, 'Give the phase a name of up to 100 characters.');
    return this.plan.renamePhase(s, access, ticket, parse(uuid, phase, 'No such phase.'), n);
  }

  @Delete('tickets/:ticket/plan/phases/:phase')
  @RequirePermission('tickets.work', 'anywhere')
  removePhase(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('phase') phase: string,
  ): Promise<ProjectPlan> {
    return this.plan.removePhase(s, access, ticket, parse(uuid, phase, 'No such phase.'));
  }

  @Post('tickets/:ticket/plan/phases/:phase/subtasks')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  addSubtask(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('phase') phase: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    return this.plan.addSubtask(
      s,
      access,
      ticket,
      parse(uuid, phase, 'No such phase.'),
      parse(addSubtask, body, 'Give the subtask a title, and check the owner and due date.'),
    );
  }

  @Put('tickets/:ticket/plan/phases/:phase/subtasks/order')
  @RequirePermission('tickets.work', 'anywhere')
  reorderSubtasks(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('phase') phase: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    const { order: o } = parse(order, body, 'Give the subtasks in their new order.');
    return this.plan.reorderSubtasks(s, access, ticket, parse(uuid, phase, 'No such phase.'), o);
  }

  @Patch('tickets/:ticket/plan/subtasks/:subtask')
  @RequirePermission('tickets.work', 'anywhere')
  updateSubtask(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('subtask') subtask: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    return this.plan.updateSubtask(
      s,
      access,
      ticket,
      parse(uuid, subtask, 'No such subtask.'),
      parse(updateSubtask, body, 'Those changes are not valid.'),
    );
  }

  /** Marks a subtask complete with a required note (an internal note) and optional time. */
  @Post('tickets/:ticket/plan/subtasks/:subtask/complete')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  complete(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('subtask') subtask: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    return this.plan.complete(
      s,
      access,
      ticket,
      parse(uuid, subtask, 'No such subtask.'),
      parse(completeBody, body, 'Write a note about how it went; time spent is in minutes.'),
    );
  }

  /** Reopens a completed subtask (managers and project roles), with a reason. */
  @Post('tickets/:ticket/plan/subtasks/:subtask/reopen')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  reopen(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('subtask') subtask: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    return this.plan.reopen(
      s,
      access,
      ticket,
      parse(uuid, subtask, 'No such subtask.'),
      parse(reopenBody, body, 'Say why it is being reopened.'),
    );
  }

  /** The owner books (or clears) their own time for a subtask. */
  @Put('tickets/:ticket/plan/subtasks/:subtask/booking')
  @RequirePermission('tickets.work', 'anywhere')
  book(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('subtask') subtask: string,
    @Body() body: unknown,
  ): Promise<ProjectPlan> {
    return this.plan.book(
      s,
      access,
      ticket,
      parse(uuid, subtask, 'No such subtask.'),
      parse(book, body, 'Choose a start and end time, and when to be reminded.'),
    );
  }

  @Delete('tickets/:ticket/plan/subtasks/:subtask')
  @RequirePermission('tickets.work', 'anywhere')
  removeSubtask(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('subtask') subtask: string,
  ): Promise<ProjectPlan> {
    return this.plan.removeSubtask(s, access, ticket, parse(uuid, subtask, 'No such subtask.'));
  }
}
