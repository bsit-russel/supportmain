import ExcelJS from 'exceljs';
import type { EntryTable } from './time-report.service';

/** Cells that start like a formula are written as text so a spreadsheet never runs them. */
function guard(v: string | number): string | number {
  return typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

/** One sheet from an entry table, with real numbers in the number cells. */
export async function tableXlsx(table: EntryTable, sheetName: string): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet(sheetName);
  sheet.addRow(table.header).font = { bold: true };
  for (const line of table.lines) sheet.addRow(line.map(guard));
  sheet.columns.forEach((c) => (c.width = 16));
  return Buffer.from(await book.xlsx.writeBuffer());
}
