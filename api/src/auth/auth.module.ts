import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { MfaService } from './mfa.service';
import { MySessionsController } from './my-sessions.controller';
import { SignedInGuard } from './session.guard';

@Module({
  controllers: [AuthController, MySessionsController],
  providers: [AuthService, MfaService, SignedInGuard],
  exports: [AuthService, MfaService, SignedInGuard],
})
export class AuthModule {}
