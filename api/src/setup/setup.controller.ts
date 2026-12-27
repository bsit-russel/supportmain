import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { LoginResponse, SetupStatus } from '@supportmain/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { passwordProblem } from '../auth/passwords';
import { SESSION_COOKIE } from '../auth/sessions';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { SetupService } from './setup.service';

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const setupBody = z.object({
  code: z.string().trim().min(1).max(40),
  organisationName: z.string().trim().min(1).max(100),
  timeZone: z.string().trim().min(1).max(64).refine(isTimeZone),
  displayName: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email().max(320),
  password: z.string().min(1).max(1024),
});

/** First-run setup. Works without signing in, and only until the organisation exists. */
@Controller('setup')
export class SetupController {
  constructor(
    private readonly setup: SetupService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  async status(): Promise<SetupStatus> {
    return { needed: await this.setup.needed() };
  }

  @Post()
  async complete(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponse> {
    const parsed = setupBody.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        'Fill in every field: the setup code, the organisation name, a valid time zone, your name and a valid email address.',
      );
    }
    const problem = passwordProblem(parsed.data.password, parsed.data.email);
    if (problem) throw new BadRequestException(problem);
    const result = await this.setup.complete(parsed.data, {
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });
    if (result.status === 'already_set_up') {
      throw new ConflictException('SupportMain is already set up. Sign in instead.');
    }
    if (result.status === 'wrong_code') {
      throw new ForbiddenException(
        'That setup code is not right. Find it in the API log (see the setup guide).',
      );
    }
    res.cookie(SESSION_COOKIE, result.cookie, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: this.config.session.maxHours * 3_600_000,
    });
    return { user: result.user, mfa: 'setup' };
  }
}
