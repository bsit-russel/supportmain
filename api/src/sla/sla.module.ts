import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { SlaController } from './sla.controller';
import { SlaService } from './sla.service';
import { SlaSweepService } from './sla-sweep.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [SlaController],
  providers: [SlaService, SlaSweepService],
  exports: [SlaSweepService],
})
export class SlaModule {}
