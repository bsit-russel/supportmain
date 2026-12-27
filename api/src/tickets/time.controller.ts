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
  UseGuards,
} from '@nestjs/common';
import type { TimeCheckResult, TimeDefaults, TimeEntryView } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { TimeService } from './time.service';

const moment = z.string().datetime({ offset: true });
export const timeEntry = z.object({
  startedAt: moment,
  endedAt: moment,
  billable: z.boolean().optional(),
  onSite: z.boolean().optional(),
  travelKm: z.number().min(0).max(2000).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
});
const change = timeEntry.partial().strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException('Enter a start and an end time.');
  return parsed.data;
}

/** Time logged on a ticket. */
@Controller('tickets/:ticket/time')
@UseGuards(SignedInGuard, PermissionGuard)
export class TimeController {
  constructor(private readonly time: TimeService) {}

  @Get()
  @RequirePermission('tickets.work', 'anywhere')
  list(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<TimeEntryView[]> {
    return this.time.list(s, access, ticket);
  }

  /** When the signed-in person's latest logged time ended, so the next entry can start there. */
  @Get('last-end')
  @RequirePermission('tickets.work', 'anywhere')
  lastEnd(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<{ endedAt: string | null }> {
    return this.time.lastEnd(s, access, ticket);
  }

  /** Whether new time on this ticket starts as billable, from the customer's agreement. */
  @Get('defaults')
  @RequirePermission('tickets.work', 'anywhere')
  defaults(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<TimeDefaults> {
    return this.time.defaults(s, access, ticket);
  }

  @Post()
  @RequirePermission('tickets.work', 'anywhere')
  add(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TimeEntryView> {
    return this.time.add(s, access, ticket, parse(timeEntry, body));
  }

  /** Whether this time could be logged now (nothing is saved), so a clash can be fixed first. */
  @Post('check')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  check(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TimeCheckResult> {
    return this.time.check(s, access, ticket, parse(timeEntry, body));
  }

  @Patch(':entryId')
  @RequirePermission('tickets.work', 'anywhere')
  update(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
  ): Promise<TimeEntryView> {
    return this.time.update(s, access, ticket, entryId, parse(change, body));
  }

  @Delete(':entryId')
  @HttpCode(204)
  @RequirePermission('tickets.work', 'anywhere')
  remove(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('entryId') entryId: string,
  ): Promise<void> {
    return this.time.remove(s, access, ticket, entryId);
  }
}
