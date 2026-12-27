import { BadRequestException, Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { TimeReport } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import {
  TimeReportService,
  customerTable,
  entryTable,
  toCsv,
  toCustomerCsv,
  type TimeReportFilters,
} from './time-report.service';
import { tableXlsx } from './time-report-xlsx';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const filters = z
  .object({
    from: day,
    to: day,
    groupBy: z.enum(['customer', 'agent']).default('customer'),
    company: z.string().uuid().optional(),
    user: z.string().uuid().optional(),
    billable: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .refine((f) => f.from <= f.to, 'The period must start before it ends.')
  .refine(
    (f) => Date.parse(f.to) - Date.parse(f.from) <= 366 * 24 * 60 * 60 * 1000,
    'Choose a period of a year or less.',
  );

function parse(query: unknown): TimeReportFilters {
  const parsed = filters.safeParse(query);
  if (!parsed.success) {
    throw new BadRequestException(
      parsed.error.issues.find((i) => i.code === 'custom')?.message ??
        'Choose the first and last day of the period.',
    );
  }
  return parsed.data;
}

/** Time reports for hourly billing and payroll, for people with reports.view. */
@Controller('reports/time')
@UseGuards(SignedInGuard, PermissionGuard)
export class TimeReportController {
  constructor(private readonly reports: TimeReportService) {}

  @Get()
  @RequirePermission('reports.view', 'anywhere')
  summary(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
  ): Promise<TimeReport> {
    return this.reports.summary(s, access, parse(query));
  }

  /** Every entry in the period, as a CSV or Excel file for a spreadsheet or the accounts system. */
  @Get('export')
  @RequirePermission('reports.view', 'anywhere')
  async export(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const f = parse(query);
    const { rows, currency } = await this.reports.entries(s, access, f);
    // The customer version leaves out notes, other agents' pay detail and non-billable time.
    const q = query as { audience?: string; format?: string };
    const customer = q.audience === 'customer';
    const base = customer ? 'time-report-customer' : 'time-report';
    res.setHeader('Cache-Control', 'private, no-store');
    if (q.format === 'xlsx') {
      const table = customer
        ? customerTable(rows, currency, false)
        : entryTable(rows, currency, false);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
      res.end(await tableXlsx(table, 'Time report'));
    } else {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      res.end(customer ? toCustomerCsv(rows, currency) : toCsv(rows, currency));
    }
  }
}
