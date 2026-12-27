import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Put,
  Query,
  Redirect,
  UseGuards,
} from '@nestjs/common';
import type { WizardCheckResult, WizardView } from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { GoogleSetupService } from './google.service';

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const app = z.object({
  clientId: z.string().trim().max(200),
  clientSecret: z.string().max(500).optional(),
});

const provider = z.object({ provider: z.enum(['microsoft', 'google']) });

/** Admin, SSO Provider: Google Workspace mail and the choice of mailbox type (super admins only). */
@Controller()
@UseGuards(SignedInGuard, PermissionGuard)
export class GoogleController {
  constructor(private readonly google: GoogleSetupService) {}

  @Put('setup-wizard/mail-provider')
  @RequirePermission('organisation.configure')
  setProvider(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<WizardView> {
    return this.google.setProvider(
      s,
      parse(provider, body, 'That mail provider is not valid.').provider,
    );
  }

  @Put('setup-wizard/google')
  @RequirePermission('organisation.configure')
  save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<WizardView> {
    return this.google.save(s, parse(app, body, 'Those Google details are not valid.'));
  }

  @Post('setup-wizard/google/connect')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  connect(@CurrentSession() s: ActiveSession): Promise<{ url: string }> {
    return this.google.connectUrl(s);
  }

  @Post('setup-wizard/google/disconnect')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  disconnect(@CurrentSession() s: ActiveSession): Promise<WizardView> {
    return this.google.disconnect(s);
  }

  @Post('setup-wizard/google/test')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  test(): Promise<WizardCheckResult> {
    return this.google.test();
  }

  /** Where Google sends the browser back to after the admin signs in as the support mailbox. */
  @Get('google-mail/callback')
  @Redirect()
  @RequirePermission('organisation.configure')
  async callback(
    @CurrentSession() s: ActiveSession,
    @Query() query: Record<string, unknown>,
  ): Promise<{ url: string }> {
    // Finishing a connection changes things, so it is not allowed while viewing as someone else.
    if (s.viewingAs)
      throw new ForbiddenException('You are viewing as someone else, so this is read-only.');
    const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
    return {
      url: await this.google.callback(s, {
        code: text(query.code),
        state: text(query.state),
        error: text(query.error),
      }),
    };
  }
}
