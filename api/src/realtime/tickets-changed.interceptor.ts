import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { tap } from 'rxjs';
import type { ActiveSession } from '../auth/sessions';
import { RealtimeService } from './realtime.service';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * After any successful change under /tickets, tells everyone in the organisation that
 * tickets changed, so lists and open tickets refresh by themselves. It runs after the
 * change is saved, and carries no ticket content.
 */
@Injectable()
export class TicketsChangedInterceptor implements NestInterceptor {
  constructor(private readonly realtime: RealtimeService) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<Request & { session?: ActiveSession }>();
    return next.handle().pipe(
      tap(() => {
        if (READ_METHODS.has(req.method) || !req.session) return;
        if (req.path === '/tickets' || req.path.startsWith('/tickets/')) {
          this.realtime.ticketsChanged(req.session.organisationId);
        }
      }),
    );
  }
}
