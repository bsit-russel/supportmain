import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AccessModule } from '../access/access.module';
import { AdminModule } from '../admin/admin.module';
import { AuthModule } from '../auth/auth.module';
import { BackupController } from './backup.controller';
import { BackupService } from './backup.service';
import { RestoreGuard } from './maintenance';

@Module({
  imports: [AuthModule, AccessModule, AdminModule],
  controllers: [BackupController],
  providers: [BackupService, { provide: APP_GUARD, useClass: RestoreGuard }],
  exports: [BackupService],
})
export class BackupModule {}
