import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { CalendarController } from './calendar.controller';

@Module({ imports: [AuthModule, AccessModule], controllers: [CalendarController] })
export class CalendarModule {}
