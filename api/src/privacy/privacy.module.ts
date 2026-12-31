import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AdminModule } from '../admin/admin.module';
import { AuthModule } from '../auth/auth.module';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { FILE_STORAGE, LocalDiskStorage } from '../files/storage';
import { PrivacyController } from './privacy.controller';
import { PrivacyService } from './privacy.service';

@Module({
  imports: [AuthModule, AccessModule, AdminModule],
  controllers: [PrivacyController],
  providers: [
    PrivacyService,
    {
      provide: FILE_STORAGE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new LocalDiskStorage(config.files.dir),
    },
  ],
})
export class PrivacyModule {}
