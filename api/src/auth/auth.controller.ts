import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import type {
  IdleStatus,
  LoginResponse,
  MeResponse,
  MfaRecoveryCodes,
  MfaSetupStart,
  SignInOptions,
} from '@supportmain/shared';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { AuthService } from './auth.service';
import { MICROSOFT_ATTEMPT_COOKIE, MICROSOFT_ATTEMPT_MINUTES } from './microsoft';
import { readCookie } from './cookies';
import { MfaService, type MfaResult } from './mfa.service';
import {
  CurrentSession,
  disabledException,
  endedSessionException,
  READ_ONLY_MESSAGE,
  SignedInGuard,
} from './session.guard';
import { SESSION_COOKIE, type ActiveSession } from './sessions';

const loginBody = z.object({
  email: z.string().trim().min(3).max(320),
  password: z.string().min(1).max(1024),
});

function lockedException(minutesLeft: number, what: 'passwords' | 'codes'): HttpException {
  const minutes = minutesLeft === 1 ? '1 minute' : `${minutesLeft} minutes`;
  return new HttpException(
    {
      statusCode: 423,
      error: 'Locked',
      code: 'account_locked',
      message: `This account is locked after too many wrong ${what}. Try again in ${minutes}, or ask an administrator to unlock it.`,
    },
    423,
  );
}

function parseCode(body: unknown): string {
  const parsed = z.object({ code: z.string().trim().min(1).max(20) }).safeParse(body);
  if (!parsed.success) throw new BadRequestException('Enter the code.');
  return parsed.data.code;
}

/** Turns an MFA result into the success value, or the right error for the person. */
function unwrapMfa<T extends object>(result: MfaResult<T>): T {
  switch (result.status) {
    case 'ok':
      return result;
    case 'locked':
      throw lockedException(result.minutesLeft, 'codes');
    case 'wrong_code':
      throw new BadRequestException(
        'That code isn’t right. Use the latest code from your authenticator app, and check the time on your phone is set automatically.',
      );
    case 'not_allowed':
      throw new ConflictException(result.message);
  }
}

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly auth: AuthService,
    private readonly mfa: MfaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * The session cookie: not readable by page scripts, sent only over HTTPS, and not sent
   * with requests started by other sites (SameSite=Lax).
   */
  private cookieOptions(): CookieOptions {
    return { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
  }

  /** What the login screen offers. */
  @Get('options')
  async options(): Promise<SignInOptions> {
    return { microsoft: (await this.auth.microsoft()) !== null };
  }

  /** Starts "Sign in with Microsoft": sends the browser to Microsoft. */
  @Get('microsoft')
  async microsoftStart(@Res() res: Response): Promise<void> {
    const microsoft = await this.auth.microsoft();
    if (!microsoft) {
      res.redirect(302, '/?signin_error=microsoft_unavailable');
      return;
    }
    try {
      const { url, cookie } = await microsoft.start();
      res.cookie(MICROSOFT_ATTEMPT_COOKIE, cookie, {
        ...this.cookieOptions(),
        maxAge: MICROSOFT_ATTEMPT_MINUTES * 60_000,
      });
      res.redirect(302, url);
    } catch (error) {
      this.logger.warn(`Microsoft sign-in could not start: ${String(error)}`);
      res.redirect(302, '/?signin_error=microsoft_failed');
    }
  }

  /**
   * Asks a signed-in person to sign in with Microsoft again, to confirm a risky step such as
   * making a super admin when they have no local password. Needs the current session.
   */
  @Get('microsoft/reauth')
  async microsoftReauth(@Req() req: Request, @Res() res: Response): Promise<void> {
    const back = '/reauth-done?';
    const session = await this.auth.session(readCookie(req, SESSION_COOKIE), false);
    const microsoft = await this.auth.microsoft();
    if (!session || !microsoft) {
      res.redirect(302, `${back}result=failed`);
      return;
    }
    try {
      const { url, cookie } = await microsoft.start('reauth');
      res.cookie(MICROSOFT_ATTEMPT_COOKIE, cookie, {
        ...this.cookieOptions(),
        maxAge: MICROSOFT_ATTEMPT_MINUTES * 60_000,
      });
      res.redirect(302, url);
    } catch (error) {
      this.logger.warn(`Microsoft confirmation could not start: ${String(error)}`);
      res.redirect(302, `${back}result=failed`);
    }
  }

  /** Microsoft sends the browser back here after the person signs in (or cancels). */
  @Get('microsoft/callback')
  async microsoftCallback(@Req() req: Request, @Res() res: Response): Promise<void> {
    const attempt = readCookie(req, MICROSOFT_ATTEMPT_COOKIE);
    res.clearCookie(MICROSOFT_ATTEMPT_COOKIE, this.cookieOptions());
    const microsoft = await this.auth.microsoft();
    if (!microsoft) {
      res.redirect(302, '/?signin_error=microsoft_unavailable');
      return;
    }
    if (typeof req.query.error === 'string') {
      res.redirect(302, '/?signin_error=microsoft_cancelled');
      return;
    }
    let email: string;
    let purpose: 'signin' | 'reauth';
    try {
      ({ email, purpose } = await microsoft.finish(req.url, attempt));
    } catch (error) {
      this.logger.warn(`Microsoft sign-in failed: ${String(error)}`);
      res.redirect(302, '/?signin_error=microsoft_failed');
      return;
    }
    if (purpose === 'reauth') {
      const session = await this.auth.session(readCookie(req, SESSION_COOKIE), false);
      const ok = session ? await this.auth.markReauthenticated(session, email) : false;
      res.redirect(302, `/reauth-done?result=${ok ? 'ok' : 'failed'}`);
      return;
    }
    const result = await this.auth.signInWithMicrosoft(email, {
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });
    if (result === 'disabled') {
      res.redirect(302, '/?signin_error=account_disabled');
      return;
    }
    if (!result) {
      res.redirect(302, '/?signin_error=no_account');
      return;
    }
    res.cookie(SESSION_COOKIE, result.cookie, {
      ...this.cookieOptions(),
      maxAge: this.config.session.maxHours * 3_600_000,
    });
    res.redirect(302, '/');
  }

  /** Emails a reset link if the address has an account. The answer is the same either way. */
  @Post('password-reset')
  @HttpCode(202)
  async passwordReset(@Body() body: unknown): Promise<{ message: string }> {
    const parsed = z.object({ email: z.string().trim().min(3).max(320) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException('Enter your email address.');
    await this.auth.requestPasswordReset(parsed.data.email);
    return {
      message:
        'If there is an account for that address, we have emailed a link to reset the password. It works for 60 minutes.',
    };
  }

  /**
   * Checks a reset link when its page opens, so an expired or used link is reported before
   * the person types a new password. POST keeps the token out of server logs.
   */
  @Post('password-reset/check')
  @HttpCode(200)
  async passwordResetCheck(@Body() body: unknown): Promise<{ usable: boolean }> {
    const parsed = z.object({ token: z.string().min(1).max(200) }).safeParse(body);
    if (!parsed.success) return { usable: false };
    return { usable: await this.auth.isResetLinkUsable(parsed.data.token) };
  }

  /** Sets a new password from the link in a reset email. */
  @Post('password-reset/complete')
  @HttpCode(204)
  async passwordResetComplete(@Body() body: unknown): Promise<void> {
    const parsed = z
      .object({ token: z.string().min(1).max(200), password: z.string().max(1024) })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException('Enter a new password.');
    const result = await this.auth.completePasswordReset(parsed.data.token, parsed.data.password);
    if (!result.ok) throw new BadRequestException(result.message);
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponse> {
    const parsed = loginBody.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Enter your email address and password.');
    const result = await this.auth.signIn(parsed.data.email, parsed.data.password, {
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });
    if (result.status === 'locked') throw lockedException(result.minutesLeft, 'passwords');
    if (result.status === 'disabled') throw disabledException();
    if (result.status !== 'ok') {
      throw new UnauthorizedException('The email address or password is incorrect.');
    }
    res.cookie(SESSION_COOKIE, result.cookie, {
      ...this.cookieOptions(),
      maxAge: this.config.session.maxHours * 3_600_000,
    });
    return { user: result.user, mfa: result.mfa };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.signOut(readCookie(req, SESSION_COOKIE), {
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });
    res.clearCookie(SESSION_COOKIE, this.cookieOptions());
  }

  /** Who is signed in, and whether MFA is still needed. Works before MFA is complete. */
  @Get('me')
  async me(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<MeResponse> {
    const cookie = readCookie(req, SESSION_COOKIE);
    const session = await this.auth.session(cookie);
    const me = session ? await this.auth.currentUser(session) : null;
    if (!me) {
      if (session) throw new UnauthorizedException('You are not signed in.');
      const ended = await this.auth.endedSession(cookie);
      // A timed-out cookie is no use any more: drop it, so the message shows only once.
      if (ended?.reason === 'timeout') res.clearCookie(SESSION_COOKIE, this.cookieOptions());
      throw endedSessionException(ended);
    }
    return me;
  }

  /**
   * Counts as activity, so the session doesn't time out: the browser calls it while someone
   * is using the page (typing, clicking, scrolling) without making other requests.
   */
  @Post('activity')
  @HttpCode(204)
  async activity(@Req() req: Request): Promise<void> {
    // Not behind SignedInGuard, which refuses POSTs while viewing as someone: staying signed
    // in changes nothing for the person being viewed.
    const cookie = readCookie(req, SESSION_COOKIE);
    const session = await this.auth.session(cookie);
    if (!session) throw endedSessionException(await this.auth.endedSession(cookie));
    if (!session.mfaVerified) {
      throw new ForbiddenException('Finish signing in with your authenticator code first.');
    }
  }

  /**
   * Seconds left before the session times out, without counting as activity, so an idle
   * browser tab can check without keeping itself signed in.
   */
  @Get('idle')
  async idle(@Req() req: Request): Promise<IdleStatus> {
    const cookie = readCookie(req, SESSION_COOKIE);
    const secondsLeft = await this.auth.idleSecondsLeft(cookie);
    if (secondsLeft === null) throw endedSessionException(await this.auth.endedSession(cookie));
    return { secondsLeft };
  }

  /** The session from the cookie, whether or not MFA is complete (for the MFA steps only). */
  private async pendingSession(req: Request): Promise<ActiveSession> {
    const session = await this.auth.session(readCookie(req, SESSION_COOKIE));
    if (!session) throw new UnauthorizedException('You are not signed in.');
    if (session.viewingAs) throw new ForbiddenException(READ_ONLY_MESSAGE);
    return session;
  }

  /** Starts setting up an authenticator app: returns the QR code address. */
  @Post('mfa/setup')
  @HttpCode(200)
  async mfaSetup(@Req() req: Request): Promise<MfaSetupStart> {
    const result = await this.mfa.startSetup(await this.pendingSession(req));
    const ok = unwrapMfa(result);
    return { uri: ok.uri, secret: ok.secret };
  }

  /** Confirms the authenticator app with its first code; returns recovery codes, once. */
  @Post('mfa/setup/confirm')
  @HttpCode(200)
  async mfaSetupConfirm(@Req() req: Request, @Body() body: unknown): Promise<MfaRecoveryCodes> {
    const result = await this.mfa.confirmSetup(
      await this.pendingSession(req),
      parseCode(body),
      req.ip,
    );
    return { recoveryCodes: unwrapMfa(result).recoveryCodes };
  }

  /** Completes sign-in with an authenticator code or a recovery code. */
  @Post('mfa/verify')
  @HttpCode(200)
  async mfaVerify(
    @Req() req: Request,
    @Body() body: unknown,
  ): Promise<{ usedRecoveryCode: boolean; recoveryCodesLeft: number }> {
    const session = await this.pendingSession(req);
    const ok = unwrapMfa(await this.mfa.verify(session, parseCode(body), req.ip));
    return {
      usedRecoveryCode: ok.usedRecoveryCode,
      recoveryCodesLeft: await this.mfa.recoveryCodesLeft(session),
    };
  }

  /** Replaces the recovery codes. Needs a fully signed-in session. */
  @Post('mfa/recovery-codes')
  @HttpCode(200)
  @UseGuards(SignedInGuard)
  async mfaRecoveryCodes(@CurrentSession() session: ActiveSession): Promise<MfaRecoveryCodes> {
    return { recoveryCodes: await this.mfa.newRecoveryCodes(session) };
  }
}
