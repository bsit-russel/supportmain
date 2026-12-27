import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { UpdatesView } from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { VERSION_PATTERN } from './changelog';
import { UpdatesService } from './updates.service';

/**
 * Software updates (Settings, Admin, Updates). Super admins only: `organisation.configure` is
 * held by nobody else, not even C-level.
 */
@Controller('updates')
@UseGuards(SignedInGuard, PermissionGuard)
export class UpdatesController {
  constructor(private readonly updates: UpdatesService) {}

  @Get()
  @RequirePermission('organisation.configure')
  view(@CurrentSession() s: ActiveSession): Promise<UpdatesView> {
    return this.updates.view(s);
  }

  @Post('check')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  async check(@CurrentSession() s: ActiveSession): Promise<UpdatesView> {
    await this.updates.check(s.organisationId, s);
    return this.updates.view(s);
  }

  @Post('run')
  @HttpCode(202)
  @RequirePermission('organisation.configure')
  async run(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<UpdatesView> {
    const parsed = z.object({ version: z.string().regex(VERSION_PATTERN) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException('Say which version to install.');
    await this.updates.run(s, parsed.data.version);
    return this.updates.view(s);
  }
}
