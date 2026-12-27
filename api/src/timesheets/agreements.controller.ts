import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { AgreementView } from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { AgreementsService } from './agreements.service';
import { day } from './day';

const uuid = z.string().uuid();
const agreementBody = z
  .object({
    type: z.enum(['managed', 'block_hours', 'ad_hoc']),
    // Left out when the rate wasn't touched, so saving something else never changes it.
    hourlyRateCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
    blockValidityMonths: z.number().int().min(1).max(60).nullable(),
    monthlyMinutes: z.number().int().min(1).max(600_000).nullable(),
    monthlyFrom: day
      .refine((s) => s.endsWith('-01') && s >= '2000-01-01' && s <= '2100-01-01', {
        message: 'Choose the first month.',
      })
      .nullable(),
    rateFrom: day
      .refine((s) => s >= '2000-01-01' && s <= '2100-12-31', {
        message: 'Choose a date between 2000 and 2100.',
      })
      .optional(),
  })
  .strict()
  .refine((b) => (b.monthlyMinutes === null) === (b.monthlyFrom === null), {
    message: 'Give both the monthly hours and the month they start.',
  })
  .refine((b) => b.type === 'block_hours' || b.monthlyMinutes === null, {
    message: 'Monthly hours are for block-hours agreements.',
  });
const blockBody = z
  .object({
    minutes: z.number().int().min(1).max(600_000),
    purchasedOn: day,
    note: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

/** A customer's agreement, rate and blocks of hours: only people who manage customers. */
@Controller('agreements')
@UseGuards(SignedInGuard, PermissionGuard)
export class AgreementsController {
  constructor(private readonly agreements: AgreementsService) {}

  @Get(':company')
  @RequirePermission('customers.manage', 'anywhere')
  get(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
  ): Promise<AgreementView> {
    return this.agreements.get(s, parse(uuid, company, 'That does not exist.'));
  }

  @Put(':company')
  @RequirePermission('customers.manage', 'anywhere')
  save(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
    @Body() body: unknown,
  ): Promise<AgreementView> {
    return this.agreements.save(
      s,
      parse(uuid, company, 'That does not exist.'),
      parse(agreementBody, body, 'Choose an agreement type and enter the rate.'),
    );
  }

  @Delete(':company/rates/:date')
  @RequirePermission('customers.manage', 'anywhere')
  removeRate(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
    @Param('date') date: string,
  ): Promise<AgreementView> {
    return this.agreements.removeRate(
      s,
      parse(uuid, company, 'That does not exist.'),
      parse(day, date, 'Enter a date.'),
    );
  }

  @Post(':company/blocks')
  @RequirePermission('customers.manage', 'anywhere')
  addBlock(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
    @Body() body: unknown,
  ): Promise<AgreementView> {
    const b = parse(blockBody, body, 'Enter the hours bought and the date.');
    return this.agreements.addBlock(s, parse(uuid, company, 'That does not exist.'), {
      minutes: b.minutes,
      purchasedOn: b.purchasedOn,
      note: b.note || null,
    });
  }

  @Delete(':company/blocks/:block')
  @RequirePermission('customers.manage', 'anywhere')
  removeBlock(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
    @Param('block') block: string,
  ): Promise<AgreementView> {
    return this.agreements.removeBlock(
      s,
      parse(uuid, company, 'That does not exist.'),
      parse(uuid, block, 'That does not exist.'),
    );
  }
}
