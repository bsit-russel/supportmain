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
import type { CannedResponseView } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { CannedResponsesService } from './canned-responses.service';

const fields = {
  title: z.string().trim().min(1).max(100),
  body: z.string().trim().min(1).max(20_000),
};

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}
const FIELD_MESSAGE = 'Enter a title (up to 100 characters) and the text.';
const id = (value: string) => parse(z.string().uuid(), value, 'That does not exist.');

/**
 * Canned responses. Everyone who works tickets can use the shared ones and keep personal ones;
 * only people holding responses.manage can change the shared ones.
 */
@Controller('canned-responses')
@UseGuards(SignedInGuard, PermissionGuard)
@RequirePermission('tickets.work', 'anywhere')
export class CannedResponsesController {
  constructor(private readonly responses: CannedResponsesService) {}

  @Get()
  list(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<CannedResponseView[]> {
    return this.responses.list(s, access);
  }

  @Post()
  create(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Body() body: unknown,
  ): Promise<CannedResponseView> {
    const input = parse(
      z.object({ ...fields, shared: z.boolean().default(false) }),
      body,
      FIELD_MESSAGE,
    );
    return this.responses.create(s, access, input);
  }

  @Patch(':id')
  update(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('id') responseId: string,
    @Body() body: unknown,
  ): Promise<CannedResponseView> {
    const input = parse(z.object(fields), body, FIELD_MESSAGE);
    return this.responses.update(s, access, id(responseId), input);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('id') responseId: string,
  ): Promise<void> {
    return this.responses.remove(s, access, id(responseId));
  }
}
