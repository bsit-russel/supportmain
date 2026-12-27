import { Body, Controller, Get, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common';
import type { CompanySlaView, SlaSettingsView } from '@supportmain/shared';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { SlaService } from './sla.service';

/**
 * The SLA settings. Anyone who works tickets can read them (the customer screen shows them);
 * only super admins change them (organisation settings: SLA policies and business hours).
 */
@Controller('sla')
@UseGuards(SignedInGuard, PermissionGuard)
export class SlaController {
  constructor(private readonly sla: SlaService) {}

  @Get('settings')
  @RequirePermission('tickets.work', 'anywhere')
  settings(@CurrentSession() s: ActiveSession): Promise<SlaSettingsView> {
    return this.sla.getSettings(s);
  }

  @Put('settings')
  @RequirePermission('organisation.configure')
  updateSettings(
    @CurrentSession() s: ActiveSession,
    @Body() body: unknown,
  ): Promise<SlaSettingsView> {
    return this.sla.updateSettings(s, body);
  }

  @Get('companies/:company')
  @RequirePermission('tickets.work', 'anywhere')
  company(
    @CurrentSession() s: ActiveSession,
    @Param('company', ParseUUIDPipe) company: string,
  ): Promise<CompanySlaView> {
    return this.sla.getCompany(s, company);
  }

  @Put('companies/:company')
  @RequirePermission('organisation.configure')
  updateCompany(
    @CurrentSession() s: ActiveSession,
    @Param('company', ParseUUIDPipe) company: string,
    @Body() body: unknown,
  ): Promise<CompanySlaView> {
    return this.sla.updateCompany(s, company, body);
  }
}
