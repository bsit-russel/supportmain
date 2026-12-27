import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Currency, HolidayView, TimeSettingsView, TimesheetView } from '@supportmain/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DATED_FIELDS, type DatedField } from './config';
import { CURRENCIES } from './currencies';
import { day } from './day';
import { timesheetCsv, timesheetXlsx } from './export';
import { TimesheetsService } from './timesheets.service';

const multiplier = z.number().min(0).max(10);
const group = z.object({ pay: multiplier, bill: multiplier }).partial().strict();
const settingsBody = z
  .object({
    effectiveFrom: day.refine((s) => s.startsWith('20')).optional(),
    // The dated values are sent only when edited: one that is left out is left alone.
    roundingMinutes: z.number().int().min(1).max(120).optional(),
    pricePerKmCents: z.number().int().min(0).max(1_000_000).optional(),
    blockWarnPercent: z.number().int().min(0).max(100),
    currency: z.enum(CURRENCIES as [string, ...string[]]) as unknown as z.ZodType<Currency>,
    subtaskTimeRequired: z.boolean().optional(),
    groups: z
      .object({ business: group, afterHours: group, sundayHoliday: group })
      .partial()
      .strict()
      .optional(),
  })
  .strict();
const holidayBody = z.object({ date: day, name: z.string().trim().min(1).max(200) }).strict();
const importBody = z.object({ ics: z.string().min(1).max(500_000) }).strict();
const zaBody = z.object({ enabled: z.boolean() }).strict();
const range = z
  .object({
    from: day,
    to: day,
    user: z.string().uuid().optional(),
    format: z.enum(['csv', 'xlsx']).optional(),
    overtime: z.enum(['true', 'false']).optional(),
  })
  .refine((f) => f.from <= f.to, 'The period must start before it ends.')
  .refine(
    (f) => Date.parse(f.to) - Date.parse(f.from) <= 366 * 24 * 60 * 60 * 1000,
    'Choose a period of a year or less.',
  );

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new BadRequestException(
      parsed.error.issues.find((i) => i.code === 'custom')?.message ?? message,
    );
  }
  return parsed.data;
}

/** Timesheets, the time groups and the public-holiday calendar. */
@Controller('timesheets')
@UseGuards(SignedInGuard, PermissionGuard)
export class TimesheetsController {
  constructor(private readonly service: TimesheetsService) {}

  @Get('settings')
  @RequirePermission('tickets.work', 'anywhere')
  settings(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
  ): Promise<TimeSettingsView> {
    return this.service.settings(s, access);
  }

  /** Rounding block and multipliers: super admins only. */
  @Put('settings')
  @RequirePermission('organisation.configure')
  save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<TimeSettingsView> {
    return this.service.saveSettings(
      s,
      parse(settingsBody, body, 'Check the rounding block and the multipliers.'),
    );
  }

  @Delete('settings/changes/:field/:date')
  @RequirePermission('organisation.configure')
  removeChange(
    @CurrentSession() s: ActiveSession,
    @Param('field') field: string,
    @Param('date') date: string,
  ): Promise<TimeSettingsView> {
    if (!Object.hasOwn(DATED_FIELDS, field)) throw new BadRequestException('No such change.');
    return this.service.removeChange(s, field as DatedField, parse(day, date, 'Enter a date.'));
  }

  @Get('holidays')
  @RequirePermission('tickets.work', 'anywhere')
  holidays(
    @CurrentSession() s: ActiveSession,
    @Query('year') year?: string,
  ): Promise<{ zaHolidays: boolean; holidays: HolidayView[] }> {
    const y = Number(year);
    if (!Number.isInteger(y) || y < 2000 || y > 2100)
      throw new BadRequestException('Choose a year.');
    return this.service.holidays(s, y);
  }

  // Holiday edits: super admins and managers (tree.manage).

  @Put('holidays/za')
  @RequirePermission('tree.manage', 'anywhere')
  @HttpCode(204)
  async za(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<void> {
    await this.service.setZaHolidays(s, parse(zaBody, body, 'Choose on or off.').enabled);
  }

  @Post('holidays')
  @RequirePermission('tree.manage', 'anywhere')
  @HttpCode(204)
  async add(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<void> {
    const b = parse(holidayBody, body, 'Enter a date and a name.');
    await this.service.addHoliday(s, b.date, b.name);
  }

  @Post('holidays/import')
  @RequirePermission('tree.manage', 'anywhere')
  import(
    @CurrentSession() s: ActiveSession,
    @Body() body: unknown,
  ): Promise<{ added: number; skipped: number }> {
    return this.service.importHolidays(
      s,
      parse(importBody, body, 'Choose a calendar (.ics) file.').ics,
    );
  }

  @Delete('holidays/:date')
  @RequirePermission('tree.manage', 'anywhere')
  @HttpCode(204)
  async remove(@CurrentSession() s: ActiveSession, @Param('date') date: string): Promise<void> {
    await this.service.removeHoliday(s, parse(day, date, 'Enter a date.'));
  }

  @Post('holidays/:date/restore')
  @RequirePermission('tree.manage', 'anywhere')
  @HttpCode(204)
  async restore(@CurrentSession() s: ActiveSession, @Param('date') date: string): Promise<void> {
    await this.service.restoreHoliday(s, parse(day, date, 'Enter a date.'));
  }

  // The timesheet: your own, or (with reporting rights) a colleague's.

  @Get()
  @RequirePermission('tickets.work', 'anywhere')
  timesheet(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
  ): Promise<TimesheetView> {
    const f = parse(range, query, 'Choose the first and last day of the period.');
    return this.service.timesheet(
      s,
      access,
      f.from,
      f.to,
      f.user ?? s.userId,
      f.overtime === 'true',
    );
  }

  @Get('export')
  @RequirePermission('tickets.work', 'anywhere')
  async export(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query() query: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const f = parse(range, query, 'Choose the first and last day of the period.');
    const sheet = await this.service.timesheet(
      s,
      access,
      f.from,
      f.to,
      f.user ?? s.userId,
      f.overtime === 'true',
    );
    await this.service.audit(s, {
      from: f.from,
      to: f.to,
      user: sheet.user.id,
      format: f.format ?? 'csv',
      overtime: f.overtime === 'true',
    });
    const base = `${f.overtime === 'true' ? 'overtime' : 'timesheet'}-${f.from}-to-${f.to}`;
    res.setHeader('Cache-Control', 'private, no-store');
    if (f.format === 'xlsx') {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
      res.end(await timesheetXlsx(sheet));
    } else {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      res.end(timesheetCsv(sheet));
    }
  }
}
