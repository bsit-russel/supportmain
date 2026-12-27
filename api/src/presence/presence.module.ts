import { BadRequestException, Body, Controller, Get, Module, Put, UseGuards } from '@nestjs/common';
import {
  CHOOSABLE_STATUSES,
  type MyPresence,
  type PresenceLogEntry,
  type PresenceSettings,
  type PresenceStatus,
} from '@supportmain/shared';
import { z } from 'zod';
import { AccessModule } from '../access/access.module';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { AuthModule } from '../auth/auth.module';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { PresenceService } from './presence.service';

/** Everyone's status, and each person's own. */
@Controller('presence')
@UseGuards(SignedInGuard)
export class PresenceController {
  constructor(private readonly presence: PresenceService) {}

  /** Only a colour-coded word per person: no times, devices or whereabouts. */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission('tickets.work', 'anywhere')
  everyone(@CurrentSession() s: ActiveSession): Promise<Record<string, PresenceStatus>> {
    return this.presence.everyone(s.organisationId);
  }

  @Get('me')
  mine(@CurrentSession() s: ActiveSession): Promise<MyPresence> {
    return this.presence.mine(s.organisationId, s.userId);
  }

  /** Your own last ten status changes (kept in memory only). */
  @Get('me/log')
  log(@CurrentSession() s: ActiveSession): PresenceLogEntry[] {
    return this.presence.recent(s.userId);
  }

  @Put('me')
  choose(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<MyPresence> {
    const parsed = z
      .object({
        status: z.enum(CHOOSABLE_STATUSES),
        /** Away or Do not disturb for this long, then back to automatic. */
        minutes: z.number().int().min(5).max(1440).optional(),
      })
      .strict()
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException('Choose a status.');
    if (parsed.data.minutes !== undefined && !['away', 'dnd'].includes(parsed.data.status)) {
      throw new BadRequestException('Only Away and Do not disturb can have a time.');
    }
    return this.presence.choose(
      s.organisationId,
      s.userId,
      parsed.data.status,
      parsed.data.minutes,
    );
  }

  @Get('settings')
  settings(@CurrentSession() s: ActiveSession): Promise<PresenceSettings> {
    return this.presence.settings(s.organisationId);
  }

  @Put('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission('organisation.configure')
  saveSettings(
    @CurrentSession() s: ActiveSession,
    @Body() body: unknown,
  ): Promise<PresenceSettings> {
    const parsed = z
      .object({ lunchMinutes: z.number().int().min(5).max(240) })
      .strict()
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException('Lunch can last from 5 to 240 minutes.');
    return this.presence.saveSettings(s.organisationId, s.userId, parsed.data.lunchMinutes);
  }
}

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [PresenceController],
  providers: [PresenceService],
  exports: [PresenceService],
})
export class PresenceModule {}
