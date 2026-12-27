import {
  createParamDecorator,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import { readCookie } from './cookies';
import { SESSION_COOKIE, type ActiveSession, type EndedSession } from './sessions';

type RequestWithSession = Request & { session?: ActiveSession };

export const DISABLED_MESSAGE = 'This account is disabled. Please contact your administrator.';

/** The answer for a request from a session that timed out after a period of inactivity. */
export function timedOutException(minutes: number): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    error: 'Unauthorized',
    code: 'signed_out_idle',
    message: `You were signed out after ${minutes} minutes without activity. Please sign in again.`,
  });
}

/** The answer for a dead session cookie: says why it stopped working, when that's known. */
export function endedSessionException(ended: EndedSession): UnauthorizedException {
  if (ended?.reason === 'disabled') return disabledException();
  if (ended?.reason === 'timeout') return timedOutException(ended.minutes);
  return new UnauthorizedException('You are not signed in.');
}

/** The answer for a request from an account that has been disabled. */
export function disabledException(): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    error: 'Unauthorized',
    code: 'account_disabled',
    message: DISABLED_MESSAGE,
  });
}

/** Sent by the web app on refreshes it makes by itself (not because the person did something). */
export const BACKGROUND_HEADER = 'x-sm-background';

export const READ_ONLY_MESSAGE =
  'You are viewing as someone else, which is read-only. Stop viewing as them to make changes.';

/** Methods that only read; everything else counts as a change. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Protects an endpoint: the caller must be signed in AND have completed MFA. Put it on
 * every endpoint except the sign-in and MFA ones: @UseGuards(SignedInGuard).
 *
 * While a super admin is viewing as someone else, it refuses every request that could
 * change something (anything but GET), so viewing as someone can never act for them.
 */
@Injectable()
export class SignedInGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithSession>();
    const cookie = readCookie(req, SESSION_COOKIE);
    // A request marked as background (live refreshes after a socket message) is answered
    // without counting as activity, so unattended tabs still time out.
    const background = req.headers[BACKGROUND_HEADER] === '1';
    const session = await this.auth.session(cookie, !background);
    if (!session) throw endedSessionException(await this.auth.endedSession(cookie));
    if (session.viewingAs && !READ_METHODS.has(req.method)) {
      throw new ForbiddenException(READ_ONLY_MESSAGE);
    }
    if (!session.mfaVerified) {
      throw new ForbiddenException('Finish signing in with your authenticator code first.');
    }
    req.session = session;
    return true;
  }
}

/** The session SignedInGuard checked, as a handler parameter: @CurrentSession() session. */
export const CurrentSession = createParamDecorator(
  (_: unknown, context: ExecutionContext): ActiveSession => {
    const session = context.switchToHttp().getRequest<RequestWithSession>().session;
    if (!session) throw new Error('CurrentSession used without SignedInGuard');
    return session;
  },
);
