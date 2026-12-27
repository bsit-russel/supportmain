import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { ReportsModule } from '../reports/reports.module';
import { BlockFreezeService } from './block-freeze.service';
import { AgreementsController } from './agreements.controller';
import { AgreementsService } from './agreements.service';
import { TimesheetsController } from './timesheets.controller';
import { TimesheetsService } from './timesheets.service';

@Module({
  imports: [AuthModule, AccessModule, ReportsModule],
  controllers: [TimesheetsController, AgreementsController],
  providers: [TimesheetsService, AgreementsService, BlockFreezeService],
})
export class TimesheetsModule {}
