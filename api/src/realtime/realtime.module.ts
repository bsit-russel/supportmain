import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { PresenceModule } from '../presence/presence.module';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { PushService } from './push.service';
import { RealtimeService } from './realtime.service';
import { TicketsChangedInterceptor } from './tickets-changed.interceptor';

/** Live updates (sockets), notifications and push messages. */
@Global()
@Module({
  imports: [AuthModule, AccessModule, PresenceModule],
  controllers: [NotificationsController],
  providers: [
    RealtimeService,
    NotificationsService,
    PushService,
    { provide: APP_INTERCEPTOR, useClass: TicketsChangedInterceptor },
  ],
  exports: [RealtimeService, NotificationsService],
})
export class RealtimeModule {}
