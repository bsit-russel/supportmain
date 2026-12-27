import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { GithubReleaseSource, RELEASE_SOURCE } from './release-source';
import { UpdatesController } from './updates.controller';
import { UpdatesService } from './updates.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [UpdatesController],
  providers: [
    UpdatesService,
    {
      provide: RELEASE_SOURCE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new GithubReleaseSource(config.updates.repo),
    },
  ],
  exports: [UpdatesService],
})
export class UpdatesModule {}
