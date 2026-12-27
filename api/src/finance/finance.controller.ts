import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type {
  FinanceAgreementInput,
  FinanceAgreementList,
  FinanceAgreementRow,
  FinanceOptions,
} from '@supportmain/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentAccess } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { tableXlsx } from '../reports/time-report-xlsx';
import { FinanceGuard, RequireFinance } from './finance.guard';
import { agreementCsv, FinanceService } from './finance.service';

const uuid = z.string().uuid();
/** A real calendar day between 2000 and 2100 (anything else is a 400, never a database error). */
const day = z.string().refine((s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s < '2000-01-01' || s > '2100-12-31') return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
});
/** Free text: trimmed, and empty means nothing. */
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null));
const input = z
  .object({
    name: text(200),
    amountCents: z.number().int().min(0).max(100_000_000_000).nullable(),
    billingCycle: z.enum(['monthly', 'quarterly', 'yearly', 'once_off']).nullable(),
    dateStart: day.nullable(),
    dateEnd: day.nullable(),
    cancelled: z.boolean(),
    siteId: uuid.nullable(),
    departmentId: uuid.nullable(),
    subcontractor: text(200),
    territory: text(100),
    prorate: z.boolean(),
    companyType: text(100),
    nextInvoiceOverride: day.nullable(),
  })
  .strict()
  .refine((b) => !b.dateStart || !b.dateEnd || b.dateEnd >= b.dateStart, {
    message: 'The end date can’t be before the start date.',
  });

/** The Agreements table in Billing: only groups ticked for Finance in Visibility. */
@Controller('finance')
@UseGuards(SignedInGuard, FinanceGuard)
export class FinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Get('agreements')
  @RequireFinance('view')
  list(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<FinanceAgreementList> {
    return this.finance.list(s, access.financeEdit);
  }

  @Get('agreements/export')
  @RequireFinance('view')
  async export(
    @CurrentSession() s: ActiveSession,
    @Query('format') format: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const xlsx = format === 'xlsx';
    const { table } = await this.finance.exportTable(s, !xlsx);
    res.setHeader('Cache-Control', 'private, no-store');
    if (xlsx) {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', 'attachment; filename="agreements.xlsx"');
      res.end(await tableXlsx(table, 'Agreements'));
    } else {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="agreements.csv"');
      res.end(agreementCsv(table));
    }
  }

  @Get('options/:company')
  @RequireFinance('edit')
  options(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
  ): Promise<FinanceOptions> {
    return this.finance.options(s, this.id(company));
  }

  @Put('agreements/:company')
  @RequireFinance('edit')
  save(
    @CurrentSession() s: ActiveSession,
    @Param('company') company: string,
    @Body() body: unknown,
  ): Promise<FinanceAgreementRow> {
    const parsed = input.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.find((i) => i.code === 'custom')?.message ??
          'Check the details and try again.',
      );
    }
    return this.finance.save(s, this.id(company), parsed.data as FinanceAgreementInput);
  }

  private id(value: string): string {
    const parsed = uuid.safeParse(value);
    if (!parsed.success) throw new BadRequestException('That does not exist.');
    return parsed.data;
  }
}
