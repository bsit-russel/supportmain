import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { IdleTimeoutsController } from './idle-timeouts.controller';
import { TreeSettingsController } from './tree-settings.controller';
import { VisibilityController } from './visibility.controller';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [
    AdminController,
    IdleTimeoutsController,
    TreeSettingsController,
    VisibilityController,
  ],
  providers: [AdminService],
  exports: [AdminService],
})
export class AdminModule {}
