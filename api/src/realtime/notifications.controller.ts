import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { NotificationList, PushStatus } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { NotificationsService } from './notifications.service';
import { isPushEndpoint, PushService } from './push.service';

const subscription = z.object({
  endpoint: z.string().max(2000).refine(isPushEndpoint, 'Not a browser push address.'),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});
const endpointOnly = z.object({ endpoint: z.string().max(2000) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException('That request was not understood.');
  return parsed.data;
}

/** A person's own notifications. Everyone signed in has them, and only ever sees their own. */
@Controller('notifications')
@UseGuards(SignedInGuard)
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly push: PushService,
  ) {}

  @Get()
  list(@CurrentSession() s: ActiveSession): Promise<NotificationList> {
    return this.notifications.list(s.organisationId, s.userId);
  }

  @Post('read-all')
  @HttpCode(204)
  async readAll(@CurrentSession() s: ActiveSession): Promise<void> {
    await this.notifications.markAllRead(s.organisationId, s.userId);
  }

  @Get('push')
  pushStatus(): PushStatus {
    return { enabled: this.push.enabled, publicKey: this.push.publicKey };
  }

  @Post('push/subscribe')
  @HttpCode(204)
  async subscribe(
    @CurrentSession() s: ActiveSession,
    @Body() body: unknown,
    @Headers('user-agent') userAgent?: string,
  ): Promise<void> {
    if (!this.push.enabled) throw new BadRequestException('Push messages are not set up.');
    const sub = parse(subscription, body);
    await this.push.subscribe(s.organisationId, s.userId, {
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      userAgent: userAgent?.slice(0, 300),
    });
  }

  @Post('push/unsubscribe')
  @HttpCode(204)
  async unsubscribe(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<void> {
    await this.push.unsubscribe(s.organisationId, s.userId, parse(endpointOnly, body).endpoint);
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentSession() s: ActiveSession, @Param('id') id: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BadRequestException('Not a notification.');
    await this.notifications.markRead(s.organisationId, s.userId, id);
  }
}
