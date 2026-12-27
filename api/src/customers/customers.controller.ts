import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type {
  CompanyDetail,
  CompanySummary,
  ContactLookup,
  ContactSuggestion,
  TicketSiteOption,
} from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { normaliseDomain } from '../tickets/requesters';
import { CustomersService } from './customers.service';

const uuid = z.string().uuid();
const name = z.string().trim().min(1).max(200);
const notes = z.string().trim().max(5000).nullable();
const email = z.string().trim().email().max(320);

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}
const id = (value: string) => parse(uuid, value, 'That does not exist.');

const domainBody = z.object({
  domain: z
    .string()
    .max(300)
    .transform((v) => normaliseDomain(v))
    .refine((v): v is string => v !== null, 'Enter a domain such as example.co.za.'),
});

/**
 * The Customers screen's API: everyone who works tickets can look; the groups ticked in Admin,
 * Settings, Visibility can change (customers.manage; coordinators and managers and up by default).
 */
@Controller('customers')
@UseGuards(SignedInGuard, PermissionGuard)
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get()
  @RequirePermission('tickets.work', 'anywhere')
  list(
    @CurrentSession() s: ActiveSession,
    @Query('q') q?: string,
    @Query('archived') archived?: string,
  ): Promise<CompanySummary[]> {
    return this.customers.list(s, {
      q: q?.trim().slice(0, 100) || undefined,
      archived: archived === 'true',
    });
  }

  /** Saved contacts matching what is being typed in an email box (two letters or more). */
  @Get('suggestions')
  @RequirePermission('tickets.work', 'anywhere')
  async suggestions(
    @CurrentSession() s: ActiveSession,
    @Query('q') q?: string,
  ): Promise<ContactSuggestion[]> {
    const text = q?.trim().slice(0, 100) ?? '';
    return text.length < 2 ? [] : this.customers.suggest(s, text);
  }

  /** Looks an email address up, so the New ticket form can fill in the name and company. */
  @Get('lookup')
  @RequirePermission('tickets.work', 'anywhere')
  lookup(
    @CurrentSession() s: ActiveSession,
    @Query('email') address?: string,
  ): Promise<ContactLookup> {
    const { success, data } = email.safeParse(address);
    if (!success) return Promise.resolve({ contact: null, company: null });
    return this.customers.lookup(s, data);
  }

  /** The sites a new ticket could be about, before it exists: by requester or by company. */
  @Get('site-options')
  @RequirePermission('tickets.work', 'anywhere')
  siteOptions(
    @CurrentSession() s: ActiveSession,
    @Query('email') address?: string,
    @Query('company') company?: string,
  ): Promise<TicketSiteOption[]> {
    if (company) return this.customers.siteOptions(s, { companyId: id(company) });
    return this.customers.siteOptions(s, {
      email: parse(email, address, 'Give a full email address.'),
    });
  }

  @Get(':id')
  @RequirePermission('tickets.work', 'anywhere')
  get(@CurrentSession() s: ActiveSession, @Param('id') companyId: string): Promise<CompanyDetail> {
    return this.customers.get(s, id(companyId));
  }

  @Post()
  @RequirePermission('customers.manage', 'anywhere')
  create(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<{ id: string }> {
    const input = parse(
      z.object({ name, notes: notes.optional() }).strict(),
      body,
      'Enter a company name.',
    );
    return this.customers.create(s, input);
  }

  @Post(':id/sites')
  @RequirePermission('customers.manage', 'anywhere')
  addSite(
    @CurrentSession() s: ActiveSession,
    @Param('id') companyId: string,
    @Body() body: unknown,
  ): Promise<{ id: string }> {
    const input = parse(
      z
        .object({
          name: z.string().trim().min(1).max(200),
          address: z.string().trim().min(1).max(1000),
          notes: notes.optional(),
          contactIds: z.array(uuid).min(1).max(200),
        })
        .strict(),
      body,
      'Enter a site name, an address and at least one contact.',
    );
    return this.customers.addSite(s, id(companyId), input);
  }

  @Patch('sites/:siteId')
  @RequirePermission('customers.manage', 'anywhere')
  @HttpCode(204)
  async updateSite(
    @CurrentSession() s: ActiveSession,
    @Param('siteId') siteId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const input = parse(
      z
        .object({
          name: z.string().trim().min(1).max(200),
          address: z.string().trim().min(1).max(1000),
          notes,
          contactIds: z.array(uuid).min(1).max(200),
          archived: z.boolean(),
        })
        .partial()
        .strict(),
      body,
      'Those details are not valid.',
    );
    await this.customers.updateSite(s, id(siteId), input);
  }

  @Patch('contacts/:contactId')
  @RequirePermission('customers.manage', 'anywhere')
  @HttpCode(204)
  async updateContact(
    @CurrentSession() s: ActiveSession,
    @Param('contactId') contactId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const input = parse(
      z
        .object({
          displayName: z.string().trim().max(200).nullable(),
          phone: z.string().trim().max(50).nullable(),
          vip: z.boolean(),
          companyId: uuid,
        })
        .partial()
        .strict(),
      body,
      'Those details are not valid.',
    );
    await this.customers.updateContact(s, id(contactId), input);
  }

  @Patch(':id')
  @RequirePermission('customers.manage', 'anywhere')
  @HttpCode(204)
  async update(
    @CurrentSession() s: ActiveSession,
    @Param('id') companyId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const input = parse(
      z
        .object({ name, notes, billingContactId: uuid.nullable(), archived: z.boolean() })
        .partial()
        .strict(),
      body,
      'Those details are not valid.',
    );
    await this.customers.update(s, id(companyId), input);
  }

  @Post(':id/domains')
  @RequirePermission('customers.manage', 'anywhere')
  addDomain(
    @CurrentSession() s: ActiveSession,
    @Param('id') companyId: string,
    @Body() body: unknown,
  ): Promise<{ id: string; linkedContacts: number }> {
    const { domain } = parse(domainBody, body, 'Enter a domain such as example.co.za.');
    return this.customers.addDomain(s, id(companyId), domain);
  }

  @Delete(':id/domains/:domainId')
  @RequirePermission('customers.manage', 'anywhere')
  @HttpCode(204)
  async removeDomain(
    @CurrentSession() s: ActiveSession,
    @Param('id') companyId: string,
    @Param('domainId') domainId: string,
  ): Promise<void> {
    await this.customers.removeDomain(s, id(companyId), id(domainId));
  }

  @Post(':id/contacts')
  @RequirePermission('customers.manage', 'anywhere')
  addContact(
    @CurrentSession() s: ActiveSession,
    @Param('id') companyId: string,
    @Body() body: unknown,
  ): Promise<{ id: string }> {
    const input = parse(
      z
        .object({
          email,
          displayName: z.string().trim().max(200).optional(),
          phone: z.string().trim().max(50).optional(),
          vip: z.boolean().optional(),
        })
        .strict(),
      body,
      'Enter a valid email address.',
    );
    return this.customers.addContact(s, id(companyId), input);
  }
}
