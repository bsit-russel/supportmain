import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { FinanceController } from './finance.controller';
import { FinanceGuard } from './finance.guard';
import { FinanceService } from './finance.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [FinanceController],
  providers: [FinanceService, FinanceGuard],
})
export class FinanceModule {}
