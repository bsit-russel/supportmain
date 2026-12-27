import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { SlaReportController } from './sla-report.controller';
import { SlaReportService } from './sla-report.service';
import { TimeReportController } from './time-report.controller';
import { TimeReportService } from './time-report.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [TimeReportController, SlaReportController],
  providers: [TimeReportService, SlaReportService],
  exports: [TimeReportService],
})
export class ReportsModule {}
