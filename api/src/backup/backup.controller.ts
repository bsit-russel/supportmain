import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  MethodNotAllowedException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { BackupsView } from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { BackupService } from './backup.service';
import { FILE_PATTERN } from './schedule';

const settingsSchema = z.object({
  enabled: z.boolean(),
  runAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  keepDaily: z.number().int().min(1).max(60),
  keepWeekly: z.number().int().min(0).max(52),
  targetType: z.enum(['none', 'path', 'smb']),
  targetPath: z.string().trim().max(500),
  smbHost: z.string().trim().max(253),
  smbShare: z.string().trim().max(80),
  smbFolder: z.string().trim().max(400),
  smbUser: z.string().trim().max(200),
  /** Left out to keep the one that is saved. */
  smbPassword: z.string().max(200).optional(),
  passphrase: z.string().min(12).max(200).optional(),
  /** The person's own password, needed to change the backup password or where copies go. */
  password: z.string().max(200).optional(),
});

export type BackupSettingsInput = z.infer<typeof settingsSchema>;

const restoreSchema = z.object({
  name: z.string().regex(FILE_PATTERN),
  location: z.enum(['local', 'remote']),
  passphrase: z.string().min(1).max(200),
  password: z.string().max(200).optional(),
  mailOff: z.boolean().optional(),
});

const downloadSchema = z.object({
  name: z.string().regex(FILE_PATTERN),
  location: z.enum(['local', 'remote']),
  password: z.string().max(200).optional(),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const field = String(parsed.error.issues[0]?.path[0] ?? '');
  throw new BadRequestException(
    field === 'passphrase'
      ? 'The backup password needs at least 12 characters.'
      : 'Check what you have filled in.',
  );
}

/** Backups and restores (Settings, Admin, Backups). Super admins only: a backup holds everything. */
@Controller('backups')
@UseGuards(SignedInGuard, PermissionGuard)
export class BackupController {
  constructor(private readonly backups: BackupService) {}

  @Get()
  @RequirePermission('organisation.configure')
  view(@CurrentSession() s: ActiveSession): Promise<BackupsView> {
    return this.backups.view(s);
  }

  @Put('settings')
  @RequirePermission('organisation.configure')
  async save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<BackupsView> {
    await this.backups.save(s, parse(settingsSchema, body));
    return this.backups.view(s);
  }

  @Post('run')
  @HttpCode(202)
  @RequirePermission('organisation.configure')
  async run(@CurrentSession() s: ActiveSession): Promise<BackupsView> {
    await this.backups.request(s, 'backup');
    return this.backups.view(s);
  }

  @Post('test')
  @HttpCode(202)
  @RequirePermission('organisation.configure')
  async test(@CurrentSession() s: ActiveSession): Promise<BackupsView> {
    await this.backups.request(s, 'test');
    return this.backups.view(s);
  }

  @Post('download')
  @HttpCode(202)
  @RequirePermission('organisation.configure')
  async download(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<BackupsView> {
    await this.backups.download(s, parse(downloadSchema, body));
    return this.backups.view(s);
  }

  @Get('download/:id')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermission('organisation.configure')
  async downloadFile(
    @CurrentSession() s: ActiveSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: { method: string },
  ): Promise<StreamableFile> {
    // A HEAD request would use the copy up without sending it.
    if (request.method !== 'GET') throw new MethodNotAllowedException();
    const file = await this.backups.downloadFile(s, id);
    return new StreamableFile(file.stream, {
      type: 'application/octet-stream',
      disposition: `attachment; filename="${file.name}"`,
      length: file.size,
    });
  }

  @Post('restore')
  @HttpCode(202)
  @RequirePermission('organisation.configure')
  async restore(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<BackupsView> {
    await this.backups.restore(s, parse(restoreSchema, body));
    return this.backups.view(s);
  }
}
