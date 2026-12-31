import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AccessModule } from './access/access.module';
import { AdminModule } from './admin/admin.module';
import { AuditModule } from './audit/audit.module';
import { BackupModule } from './backup/backup.module';
import { HomeModule } from './home/home-layout';
import { TablePreferencesModule } from './user-settings/table-preferences';
import { ThemeModule } from './theme/theme';
import { DesktopModule } from './desktop/desktop.module';
import { PresenceModule } from './presence/presence.module';
import { UserSettingsModule } from './user-settings/user-settings';
import { TicketsModule } from './tickets/tickets.module';
import { FinanceModule } from './finance/finance.module';
import { ReportsModule } from './reports/reports.module';
import { CustomersModule } from './customers/customers.module';
import { PersonalTasksModule } from './personal-tasks/personal-tasks.module';
import { CalendarModule } from './calendar/calendar.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { JobsModule } from './jobs/jobs.module';
import { RealtimeModule } from './realtime/realtime.module';
import { RuntimeSettingsModule } from './runtime-settings/runtime-settings';
import { SetupModule } from './setup/setup.module';
import { MailModule } from './mail/mail.module';
import { PrivacyModule } from './privacy/privacy.module';
import { ScanModule } from './scan/scan.module';
import { SlaModule } from './sla/sla.module';
import { UpdatesModule } from './updates/updates.module';
import { TimesheetsModule } from './timesheets/timesheets.module';

@Module({
  imports: [
    ConfigModule,
    DbModule,
    RuntimeSettingsModule,
    JobsModule,
    AuthModule,
    AccessModule,
    AdminModule,
    SetupModule,
    AuditModule,
    RealtimeModule,
    TicketsModule,
    HomeModule,
    UserSettingsModule,
    PresenceModule,
    DesktopModule,
    TablePreferencesModule,
    ThemeModule,
    ReportsModule,
    FinanceModule,
    CustomersModule,
    PrivacyModule,
    PersonalTasksModule,
    CalendarModule,
    SlaModule,
    TimesheetsModule,
    UpdatesModule,
    BackupModule,
    MailModule,
    ScanModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
