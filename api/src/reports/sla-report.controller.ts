import { BadRequestException, Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { SlaReport } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { tableXlsx } from './time-report-xlsx';
import {
  breachTable,
  SlaReportService,
  summaryTable,
  tableCsv,
  type SlaReportFilters,
} from './sla-report.service';

/** A real calendar day (anything else is a 400, never a database error). */
const day = z.string().refine((s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s < '2000-01-01' || s > '2100-12-31') return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
});
const filters = z
  .object({
    from: day,
    to: day,
    company: z.string().uuid().optional(),
    priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
    team: z.string().uuid().optional(),
  })
  .refine((f) => f.from <= f.to, 'The period must start before it ends.')
  .refine(
    (f) => Date.parse(f.to) - Date.parse(f.from) <= 366 * 24 * 60 * 60 * 1000,
    'Choose a period of a year or less.',
  );

function parse(query: unknown): SlaReportFilters {
  const parsed = filters.safeParse(query);
  if (!parsed.success) {
    throw new BadRequestException(
      parsed.error.issues.find((i) => i.code === 'custom')?.message ??
        'Choose the first and last day of the period.',
    );
  }
  return parsed.data;
}

/** The SLA compliance report, for people with reports.view. */
@Controller('reports/sla')
@UseGuards(SignedInGuard, PermissionGuard)
export class SlaReportController {
  constructor(private readonly reports: SlaReportService) {}

  @Get()
  @RequirePermission('reports.view', 'anywhere')
  summary(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
  ): Promise<SlaReport> {
    return this.reports.report(s, access, parse(query), 'sla_report.viewed');
  }

  /** The summary or the breached tickets, as CSV or Excel. */
  @Get('export')
  @RequirePermission('reports.view', 'anywhere')
  async export(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const report = await this.reports.report(s, access, parse(query), 'sla_report.exported');
    const q = query as { part?: string; format?: string };
    const breaches = q.part === 'breaches';
    const table = breaches ? breachTable(report) : summaryTable(report);
    const base = breaches ? 'sla-breaches' : 'sla-report';
    res.setHeader('Cache-Control', 'private, no-store');
    if (q.format === 'xlsx') {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
      res.end(await tableXlsx(table, breaches ? 'Breached tickets' : 'SLA report'));
    } else {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      res.end(tableCsv(table));
    }
  }
}
