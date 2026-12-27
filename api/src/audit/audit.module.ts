import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { AuditController } from './audit.controller';

@Module({ imports: [AuthModule, AccessModule], controllers: [AuditController] })
export class AuditModule {}
