import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { FILE_STORAGE, LocalDiskStorage } from '../files/storage';
import { CannedResponsesController } from './canned-responses.controller';
import { CannedResponsesService } from './canned-responses.service';
import { ConversationController } from './conversation.controller';
import { ConversationService, MAX_FILES_PER_MESSAGE } from './conversation.service';
import { MergeService } from './merge.service';
import { ListPreferencesController, ListPreferencesService } from './list-preferences';
import { PlanController } from './plan.controller';
import { PlanService } from './plan.service';
import { TicketsController } from './tickets.controller';
import { TicketsService } from './tickets.service';
import { TicketTypesController } from './ticket-types.controller';
import { TicketTypesService } from './ticket-types.service';
import { WatchersService } from './watchers.service';
import { TimeController } from './time.controller';
import { TimeService } from './time.service';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    // Uploads are held in memory (no storage set) up to the size limit, then saved by
    // the conversation service.
    MulterModule.registerAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        limits: { fileSize: config.files.maxBytes, files: MAX_FILES_PER_MESSAGE, fields: 10 },
        defParamCharset: 'utf8',
      }),
    }),
  ],
  controllers: [
    TicketsController,
    PlanController,
    ConversationController,
    TimeController,
    TicketTypesController,
    CannedResponsesController,
    ListPreferencesController,
  ],
  providers: [
    TicketsService,
    MergeService,
    PlanService,
    ConversationService,
    TimeService,
    WatchersService,
    TicketTypesService,
    CannedResponsesService,
    ListPreferencesService,
    {
      provide: FILE_STORAGE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new LocalDiskStorage(config.files.dir),
    },
  ],
  exports: [TicketsService],
})
export class TicketsModule {}
