import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import type {
  WizardCheckResult,
  WizardHostCheck,
  WizardStepId,
  WizardView,
} from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { WizardService, WIZARD_STEPS } from './wizard.service';

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const site = z.object({
  deskHost: z.string().trim().max(253),
  portalHost: z.string().trim().max(253),
  kbHost: z.string().trim().max(253),
  tlsMode: z.enum(['internal', 'acme', 'dns', 'custom']),
  dnsProvider: z.enum(['cloudflare']).nullable().optional(),
  dnsToken: z.string().max(200).optional(),
});

const microsoft = z.object({
  tenantId: z.string().trim().max(60),
  clientId: z.string().trim().max(60),
  clientSecret: z.string().max(500).optional(),
  signInEnabled: z.boolean(),
});

const certificate = z.object({
  certificate: z.string().min(1).max(60_000),
  privateKey: z.string().min(1).max(20_000),
});

const step = z.object({ state: z.enum(['open', 'done', 'skipped']) });

/** The first-run setup wizard (Admin, Setup): super admins only. */
@Controller('setup-wizard')
@UseGuards(SignedInGuard, PermissionGuard)
export class WizardController {
  constructor(private readonly wizard: WizardService) {}

  @Get()
  @RequirePermission('organisation.configure')
  view(@CurrentSession() s: ActiveSession): Promise<WizardView> {
    return this.wizard.view(s);
  }

  @Put('site')
  @RequirePermission('organisation.configure')
  saveSite(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<WizardView> {
    return this.wizard.saveSite(s, parse(site, body, 'Those site settings are not valid.'));
  }

  @Post('site/certificate')
  @RequirePermission('organisation.configure')
  uploadCertificate(
    @CurrentSession() s: ActiveSession,
    @Body() body: unknown,
  ): Promise<WizardView> {
    const input = parse(certificate, body, 'Paste both the certificate and its private key.');
    return this.wizard.uploadCertificate(s, input.certificate, input.privateKey);
  }

  @Post('site/check')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  checkSite(@CurrentSession() s: ActiveSession): Promise<WizardHostCheck[]> {
    return this.wizard.checkHosts(s);
  }

  @Post('site/apply')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  applySite(@CurrentSession() s: ActiveSession): Promise<WizardCheckResult> {
    return this.wizard.apply(s);
  }

  @Put('microsoft')
  @RequirePermission('organisation.configure')
  saveMicrosoft(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<WizardView> {
    return this.wizard.saveMicrosoft(
      s,
      parse(microsoft, body, 'Those Microsoft 365 details are not valid.'),
    );
  }

  @Post('microsoft/test')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  testMicrosoft(): Promise<WizardCheckResult> {
    return this.wizard.testMicrosoft();
  }

  @Put('steps/:step')
  @RequirePermission('organisation.configure')
  setStep(
    @CurrentSession() s: ActiveSession,
    @Param('step') id: string,
    @Body() body: unknown,
  ): Promise<WizardView> {
    if (!WIZARD_STEPS.includes(id as WizardStepId)) {
      throw new BadRequestException('That setup step is not valid.');
    }
    return this.wizard.setStep(
      s,
      id as WizardStepId,
      parse(step, body, 'That setup state is not valid.').state,
    );
  }

  @Put('dismissed')
  @RequirePermission('organisation.configure')
  dismiss(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<WizardView> {
    const { dismissed } = parse(z.object({ dismissed: z.boolean() }), body, 'That is not valid.');
    return this.wizard.dismiss(s, dismissed);
  }
}
