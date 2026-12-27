import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type {
  AgentOption,
  AssignablePerson,
  BulkAssignResult,
  MergeTicketsResult,
  MyTicketCounts,
  PoolCount,
  TicketChange,
  TicketPage,
  TicketTypeView,
  TicketView,
} from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { MAX_MERGE, MergeService } from './merge.service';
import { TICKET_COLUMN_SORTS, TICKET_SORTS, TicketsService } from './tickets.service';

const STATUSES = ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed_no_response'] as const;
/** Lists can ask for cancelled tickets; a ticket is cancelled only with its own action. */
const LIST_STATUSES = [...STATUSES, 'reopened', 'merged', 'cancelled'] as const;
const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const uuid = z.string().uuid();
const subject = z.string().trim().min(1).max(500);
const email = z.string().trim().email().max(320);
const name = z.string().trim().max(200);
const dueAt = z.string().datetime({ offset: true }).nullable();
const tags = z.array(z.string().trim().min(1).max(50)).max(30);
/** A project ticket's mail contacts: requesters at its company. */
const contactIds = z.array(uuid).max(50);
/** A comma-separated list of allowed values in a query string. */
const list = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .string()
    .transform((v) => v.split(','))
    .pipe(z.array(z.enum(values)));

const filters = z.object({
  status: list(LIST_STATUSES).optional(),
  priority: list(PRIORITIES).optional(),
  assignee: z.union([uuid, z.enum(['me', 'none'])]).optional(),
  team: z.union([uuid, z.literal('none')]).optional(),
  requester: uuid.optional(),
  company: uuid.optional(),
  site: uuid.optional(),
  vip: z
    .enum(['true'])
    .transform(() => true)
    .optional(),
  // Only tickets the person may work (their teams, and everything below), for the Home widget.
  workable: z
    .enum(['true'])
    .transform(() => true)
    .optional(),
  unknownSender: z
    .enum(['true'])
    .transform(() => true)
    .optional(),
  type: uuid.optional(),
  kind: z.enum(['service', 'project']).optional(),
  // Several tags, separated by commas: a ticket must carry all of them.
  tag: z
    .string()
    .transform((v) =>
      v
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().max(50)).min(1).max(10))
    .optional(),
  q: z.string().trim().min(1).max(200).optional(),
  sort: z.enum(TICKET_SORTS).optional(),
  sortColumn: z.enum(TICKET_COLUMN_SORTS).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  vipFirst: z
    .enum(['true'])
    .transform(() => true)
    .optional(),
  scheduledFrom: z.string().datetime({ offset: true }).optional(),
  scheduledTo: z.string().datetime({ offset: true }).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

const createBody = z.object({
  subject,
  /** Required for service tickets; project tickets belong to a company instead. */
  requesterEmail: email.optional(),
  requesterName: name.optional(),
  companyId: uuid.optional(),
  contactIds: contactIds.optional(),
  priority: z.enum(PRIORITIES).optional(),
  typeId: uuid,
  /** Project tickets only: start the plan from a saved template. */
  templateId: uuid.optional(),
  /** Required: a team the person works, or null to send it to the coordinators' Unassigned pool. */
  teamNodeId: uuid.nullable(),
  assigneeUserId: uuid.nullable().optional(),
  dueAt: dueAt.optional(),
  tags: tags.optional(),
  /** Left out, the requester's only site fills in; null keeps it empty. */
  siteId: uuid.nullable().optional(),
});

const updateBody = z
  .object({
    subject,
    status: z.enum(STATUSES),
    priority: z.enum(PRIORITIES),
    typeId: uuid,
    dueAt,
    tags,
    requesterEmail: email,
    requesterName: name,
    companyId: uuid,
    contactIds,
    siteId: uuid.nullable(),
  })
  .partial()
  .strict();

const when = z.string().datetime({ offset: true });

const assignBody = z
  .object({
    teamNodeId: uuid.nullable(),
    assigneeUserId: uuid.nullable(),
    schedule: z
      .object({
        start: when,
        end: when,
        onSite: z.boolean().optional(),
        remindMinutes: z.number().int().min(0).max(10080).nullable().optional(),
      })
      .strict()
      .nullable(),
  })
  .partial()
  .strict();

const mergeBody = z
  .object({
    tickets: z.array(z.string().trim().min(1).max(40)).min(2).max(MAX_MERGE),
    keep: z.string().trim().min(1).max(40),
  })
  .strict();

const bulkAssignBody = z
  .object({
    tickets: z.array(z.string().trim().min(1).max(40)).min(1).max(100),
    teamNodeId: uuid.nullable().optional(),
    assigneeUserId: uuid.nullable().optional(),
  })
  .strict()
  .refine((b) => b.teamNodeId !== undefined || b.assigneeUserId !== undefined);

/** Tickets, for anyone who works tickets somewhere. What each person sees is decided per ticket. */
@Controller()
@UseGuards(SignedInGuard, PermissionGuard)
export class TicketsController {
  constructor(
    private readonly tickets: TicketsService,
    private readonly merging: MergeService,
  ) {}

  @Get('ticket-types')
  @RequirePermission('tickets.work', 'anywhere')
  types(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<TicketTypeView[]> {
    return this.tickets.types(s, access);
  }

  /** Who a ticket in this team can be given to, for people who assign tickets there. */
  @Get('teams/:nodeId/agents')
  @RequirePermission('tickets.assign', 'nodeId')
  agents(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId') nodeId: string,
  ): Promise<AgentOption[]> {
    return this.tickets.agents(s, parse(uuid, nodeId, 'No such team.'));
  }

  /**
   * Everyone who works a team the person can assign in, with their team, so a ticket can be
   * given to someone by typing their name. For coordinators, managers and above.
   */
  @Get('assignable-people')
  @RequirePermission('tickets.assign', 'anywhere')
  assignablePeople(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<AssignablePerson[]> {
    return this.tickets.assignablePeople(s, access);
  }

  @Get('tags')
  @RequirePermission('tickets.work', 'anywhere')
  tags(@CurrentSession() s: ActiveSession, @Query('q') q?: string): Promise<string[]> {
    return this.tickets.tagSuggestions(s, parse(z.string().max(50).default(''), q, 'Too long.'));
  }

  @Get('tickets')
  @RequirePermission('tickets.work', 'anywhere')
  list(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
  ): Promise<TicketPage> {
    return this.tickets.list(s, access, parse(filters, query, 'Those filters are not valid.'));
  }

  /** How many open tickets wait in the Unassigned pool, for people who assign tickets. */
  @Get('tickets/pool-count')
  @RequirePermission('tickets.assign', 'anywhere')
  poolCount(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<PoolCount> {
    return this.tickets.poolCount(s, access);
  }

  /** The person's own open ticket counts, for the Home dashboard. */
  @Get('tickets/my-counts')
  @RequirePermission('tickets.work', 'anywhere')
  myCounts(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<MyTicketCounts> {
    return this.tickets.myCounts(s, access);
  }

  @Get('tickets/:ticket')
  @RequirePermission('tickets.work', 'anywhere')
  get(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<TicketView> {
    return this.tickets.get(s, access, ticket);
  }

  @Get('ticket-sites')
  @RequirePermission('tickets.work', 'anywhere')
  siteFilterOptions(@CurrentSession() s: ActiveSession) {
    return this.tickets.siteFilterOptions(s);
  }

  @Get('tickets/:ticket/sites')
  @RequirePermission('tickets.work', 'anywhere')
  siteOptions(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ) {
    return this.tickets.siteOptions(s, access, ticket);
  }

  @Get('tickets/:ticket/history')
  @RequirePermission('tickets.work', 'anywhere')
  history(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<TicketChange[]> {
    return this.tickets.history(s, access, ticket);
  }

  @Post('tickets')
  @RequirePermission('tickets.work', 'anywhere')
  create(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Body() body: unknown,
  ): Promise<TicketView> {
    const input = parse(
      createBody,
      body,
      'Enter a subject and the requester’s email address, and choose a team or the coordinators.',
    );
    return this.tickets.create(s, access, input);
  }

  @Patch('tickets/:ticket')
  @RequirePermission('tickets.work', 'anywhere')
  update(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TicketView> {
    const input = parse(updateBody, body, 'Those changes are not valid.');
    return this.tickets.update(s, access, ticket, input);
  }

  @Post('tickets/:ticket/assign')
  @RequirePermission('tickets.work', 'anywhere')
  assign(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TicketView> {
    const input = parse(assignBody, body, 'Choose a team or a person.');
    return this.tickets.assign(s, access, ticket, input);
  }

  /** Assigns up to 100 tickets at once; those the person may not change are skipped. */
  @Post('tickets-bulk/assign')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  bulkAssign(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Body() body: unknown,
  ): Promise<BulkAssignResult> {
    const { tickets, ...input } = parse(
      bulkAssignBody,
      body,
      'Choose up to 100 tickets and a team or a person.',
    );
    return this.tickets.bulkAssign(s, access, tickets, input);
  }

  /** Merges tickets of one customer into one of them. All or nothing; it can't be undone. */
  @Post('tickets-bulk/merge')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  merge(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Body() body: unknown,
  ): Promise<MergeTicketsResult> {
    const { tickets, keep } = parse(mergeBody, body, 'Choose two or more tickets and one to keep.');
    return this.merging.merge(s, access, tickets, keep);
  }

  /** Cancels a ticket logged by mistake or as a test. It can't be undone. */
  @Post('tickets/:ticket/cancel')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  cancel(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<TicketView> {
    return this.tickets.cancel(s, access, ticket);
  }
}
