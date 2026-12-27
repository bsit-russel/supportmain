import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { ColleagueTasksController, PersonalTasksController } from './personal-tasks.controller';
import { TaskRemindersService } from './reminders.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [PersonalTasksController, ColleagueTasksController],
  providers: [TaskRemindersService],
})
export class PersonalTasksModule {}
