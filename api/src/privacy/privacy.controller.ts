import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { ErasurePreview, ErasureResult } from '@supportmain/shared';
import type { Response } from 'express';
import { pipeline } from 'node:stream';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { AdminService } from '../admin/admin.service';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { PrivacyService, type DataExport } from './privacy.service';

function id(value: string): string {
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw new BadRequestException('That does not exist.');
  return parsed.data;
}

function send(res: Response, file: DataExport): void {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, no-store');
  pipeline(file.stream, res, () => undefined);
}

/**
 * A person's right to see and to delete what is held about them (POPIA and similar laws).
 * Super admins only.
 */
@Controller('privacy')
@UseGuards(SignedInGuard, PermissionGuard)
@RequirePermission('organisation.configure')
export class PrivacyController {
  constructor(
    private readonly privacy: PrivacyService,
    private readonly admin: AdminService,
  ) {}

  @Get('contacts/:contactId/export')
  async exportContact(
    @CurrentSession() s: ActiveSession,
    @Param('contactId') contactId: string,
    @Query('notes') notes: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    send(res, await this.privacy.exportContact(s, id(contactId), notes === 'true'));
  }

  @Get('contacts/:contactId/erasure')
  preview(
    @CurrentSession() s: ActiveSession,
    @Param('contactId') contactId: string,
  ): Promise<ErasurePreview> {
    return this.privacy.preview(s, id(contactId));
  }

  /** Can't be undone, so it asks for the same confirmation as making a super admin. */
  @Post('contacts/:contactId/erasure')
  @HttpCode(200)
  async erase(
    @CurrentSession() s: ActiveSession,
    @Param('contactId') contactId: string,
    @Body() body: unknown,
  ): Promise<ErasureResult> {
    const parsed = z.object({ password: z.string().max(256).default('') }).safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Type your password.');
    const contact = id(contactId);
    await this.admin.confirmIdentity(s, s.realUserId, parsed.data.password);
    return this.privacy.erase(s, contact);
  }

  @Get('people/:userId/export')
  async exportPerson(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
    @Query('notes') notes: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    send(res, await this.privacy.exportPerson(s, id(userId), notes === 'true'));
  }
}
