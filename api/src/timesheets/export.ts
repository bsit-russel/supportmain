import type { TimesheetView } from '@supportmain/shared';
import ExcelJS from 'exceljs';
import { csvField } from '../reports/time-report.service';

/** The short group names used on screen and in exports. */
export const GROUP_CODES = { business: 'BH', afterHours: 'AH', sundayHoliday: 'Sun/Pub' } as const;

const hours = (minutes: number) => Number((minutes / 60).toFixed(2));

const HEADER = [
  'Date',
  'Start',
  'End',
  'Ticket',
  'Subject',
  'Customer',
  'Group',
  'Location',
  'Billable',
  'Logged hours',
  'Rounded hours',
  'Business hours',
  'After hours',
  'Sunday and holiday hours',
  'Pay hours',
  'Billed hours',
];

function lines(sheet: TimesheetView): (string | number)[][] {
  return sheet.entries.map((e) => [
    e.date,
    e.start,
    e.end,
    e.ticket,
    e.subject,
    e.company,
    GROUP_CODES[e.group],
    e.onSite ? 'On-site' : 'Remote',
    e.billable ? 'Yes' : 'No',
    hours(e.rawMinutes),
    hours(e.roundedMinutes),
    hours(e.business),
    hours(e.afterHours),
    hours(e.sundayHoliday),
    hours(e.payMinutes),
    hours(e.billedMinutes),
  ]);
}

function totalRow(sheet: TimesheetView): (string | number)[] {
  const t = sheet.total;
  return [
    'Total',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    hours(t.rawMinutes),
    hours(t.roundedMinutes),
    hours(t.business),
    hours(t.afterHours),
    hours(t.sundayHoliday),
    hours(t.payMinutes),
    hours(t.billedMinutes),
  ];
}

export function timesheetCsv(sheet: TimesheetView): string {
  const rows = [HEADER, ...lines(sheet), totalRow(sheet)];
  return '﻿' + rows.map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
}

/** Two sheets: every entry, and one line per day (what an overtime form asks for). */
export async function timesheetXlsx(sheet: TimesheetView): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const entries = book.addWorksheet('Entries');
  entries.addRow(HEADER).font = { bold: true };
  for (const r of lines(sheet)) entries.addRow(r.map(guard));
  entries.addRow(totalRow(sheet)).font = { bold: true };
  entries.columns.forEach((c, i) => (c.width = i === 4 ? 40 : 16));

  const days = book.addWorksheet('Days');
  days.addRow([
    'Date',
    'Public holiday',
    'Rounded hours',
    'Business hours',
    'After hours',
    'Sunday and holiday hours',
    'Pay hours',
    'Billed hours',
  ]).font = { bold: true };
  for (const d of sheet.days) {
    days.addRow([
      d.date,
      guard(d.holiday ?? ''),
      hours(d.roundedMinutes),
      hours(d.business),
      hours(d.afterHours),
      hours(d.sundayHoliday),
      hours(d.payMinutes),
      hours(d.billedMinutes),
    ]);
  }
  const t = sheet.total;
  days.addRow([
    'Total',
    '',
    hours(t.roundedMinutes),
    hours(t.business),
    hours(t.afterHours),
    hours(t.sundayHoliday),
    hours(t.payMinutes),
    hours(t.billedMinutes),
  ]).font = { bold: true };
  days.columns.forEach((c) => (c.width = 18));
  return Buffer.from(await book.xlsx.writeBuffer());
}

/** A text cell starting with = + - @ would be run as a formula, so it gets a quote. */
function guard(v: string | number): string | number {
  return typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}
