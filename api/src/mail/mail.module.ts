import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { FILE_STORAGE, LocalDiskStorage } from '../files/storage';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';
import { TicketsModule } from '../tickets/tickets.module';
import { MAIL_CONNECTORS, type MailConnectorFactory } from './connector';
import { GoogleConnectorFactory } from './gmail-connector';
import { GOOGLE_ENDPOINTS, GOOGLE_ENDPOINTS_TOKEN, type GoogleEndpoints } from './google-client';
import { GraphConnectorFactory } from './graph-connector';
import { ProviderConnectorFactory } from './provider-connector';
import { FontsService } from './fonts.service';
import {
  GenericDomainsController,
  MailController,
  MailTicketController,
  ReplyFontController,
} from './mail.controller';
import { MailService } from './mail.service';
import { SignaturesController } from './signatures.controller';
import { SignaturesService } from './signatures.service';

/** Email-to-ticket: reads the support mailbox, sends replies, and the Admin, Mail settings. */
@Module({
  imports: [AuthModule, AccessModule, TicketsModule],
  controllers: [
    MailController,
    MailTicketController,
    ReplyFontController,
    GenericDomainsController,
    SignaturesController,
  ],
  providers: [
    MailService,
    FontsService,
    SignaturesService,
    {
      provide: MAIL_CONNECTORS,
      inject: [RUNTIME_SETTINGS, GOOGLE_ENDPOINTS_TOKEN],
      useFactory: (runtime: RuntimeSettings, endpoints: GoogleEndpoints): MailConnectorFactory =>
        new ProviderConnectorFactory(
          () => runtime.mailProvider(),
          new GraphConnectorFactory(() => runtime.microsoft()),
          new GoogleConnectorFactory(async () => {
            const g = await runtime.google();
            return g?.refreshToken
              ? {
                  clientId: g.clientId,
                  clientSecret: g.clientSecret,
                  refreshToken: g.refreshToken,
                  connectedAddress: g.connectedAddress,
                }
              : null;
          }, endpoints),
        ),
    },
    { provide: GOOGLE_ENDPOINTS_TOKEN, useValue: GOOGLE_ENDPOINTS },
    {
      provide: FILE_STORAGE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new LocalDiskStorage(config.files.dir),
    },
  ],
  exports: [MailService],
})
export class MailModule {}
