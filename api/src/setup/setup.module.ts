import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { GOOGLE_ENDPOINTS, GOOGLE_ENDPOINTS_TOKEN } from '../mail/google-client';
import { GoogleController } from './google.controller';
import { GoogleSetupService } from './google.service';
import { SetupController } from './setup.controller';
import { SetupService } from './setup.service';
import { WizardController } from './wizard.controller';
import { WizardService } from './wizard.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [SetupController, WizardController, GoogleController],
  providers: [
    SetupService,
    WizardService,
    GoogleSetupService,
    { provide: GOOGLE_ENDPOINTS_TOKEN, useValue: GOOGLE_ENDPOINTS },
  ],
  exports: [SetupService],
})
export class SetupModule {}
