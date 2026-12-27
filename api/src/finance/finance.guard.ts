import {
  ForbiddenException,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AccessService } from '../access/access.service';
import type { Access } from '../access/permissions';
import type { ActiveSession } from '../auth/sessions';

const LEVEL = 'supportmain:finance';

/** Says whether an endpoint needs the Finance ability to see, or to change, agreements. */
export const RequireFinance = (level: 'view' | 'edit') => SetMetadata(LEVEL, level);

type RequestWithAccess = Request & { session?: ActiveSession; access?: Access };

/**
 * Refuses the request unless the person's groups hold the Finance ability set in Admin,
 * Settings, Visibility (super admins always do). Always list it after SignedInGuard; an
 * endpoint without @RequireFinance is refused, so a forgotten decorator fails closed.
 */
@Injectable()
export class FinanceGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly accessService: AccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithAccess>();
    const session = req.session;
    if (!session) throw new Error('FinanceGuard used without SignedInGuard before it');
    const level = this.reflector.getAllAndOverride<'view' | 'edit' | undefined>(LEVEL, [
      context.getHandler(),
      context.getClass(),
    ]);
    const access = await this.accessService.forUser(session.organisationId, session.userId);
    req.access = access;
    const ok = level === 'edit' ? access.financeEdit : level === 'view' && access.financeView;
    if (!ok) throw new ForbiddenException('You do not have permission to do that.');
    return true;
  }
}
