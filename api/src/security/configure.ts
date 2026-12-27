import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from './rate-limit';

/** Headers on every API answer. The web pages get theirs from web/nginx.conf. */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Attachments open in a frame on the desk itself, never on another site.
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
}

/** What the running API needs besides its modules (tests of single features leave it out). */
export function configureApp(app: NestExpressApplication): void {
  // Requests arrive through Caddy on the private Docker network; trust it to report the
  // visitor's real address (used for session records and rate limits).
  app.set('trust proxy', 'loopback, uniquelocal');
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(rateLimit());
  // Signatures pasted from Outlook can be large (pictures included).
  app.useBodyParser('json', { limit: '1mb' });
}
