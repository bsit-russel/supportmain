import PDFDocument from 'pdfkit';
import { csvField } from '../reports/time-report.service';

/** One time entry on a project, for the internal billing report. */
export interface BillingRow {
  date: string;
  start: string;
  end: string;
  minutes: number;
  billable: boolean;
  onSite: boolean;
  /** The agent the work was for: the subtask's agent owner, else whoever logged it. Empty when it was for a third party. */
  agent: string;
  /** Whoever entered the time. */
  loggedBy: string;
  /** The phase of the subtask the time was logged on; empty for other time on the ticket. */
  /** The outside person or company the subtask is for, when it has one. */
  thirdParty: string;
  phase: string;
  subtask: string;
  note: string;
}

export interface BillingInput {
  reference: string;
  subject: string;
  company: string;
  generatedAt: Date;
  timeZone: string;
  rows: readonly BillingRow[];
}

const hours = (minutes: number) => (minutes / 60).toFixed(2);

/** Totals by a label, biggest first. */
export function totalsBy(
  rows: readonly BillingRow[],
  label: (r: BillingRow) => string,
): { name: string; minutes: number }[] {
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(label(r), (totals.get(label(r)) ?? 0) + r.minutes);
  return [...totals]
    .map(([name, minutes]) => ({ name, minutes }))
    .sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
}

export const NO_PHASE = 'Not on a subtask';

/**
 * The project's time as CSV for internal accounting: one line per
 * time entry with its phase, subtask and the completion note. Never sent to the customer.
 */
export function toBillingCsv(input: BillingInput): string {
  const header = [
    'Date',
    'Start',
    'End',
    'Minutes',
    'Hours',
    'Billable',
    'Location',
    'Agent',
    'Third party',
    'Logged by',
    'Phase',
    'Subtask',
    'Note',
    'Ticket',
    'Subject',
    'Company',
  ];
  const lines = input.rows.map((r) =>
    [
      r.date,
      r.start,
      r.end,
      r.minutes,
      hours(r.minutes),
      r.billable ? 'Yes' : 'No',
      r.onSite ? 'On-site' : 'Remote',
      r.agent,
      r.thirdParty,
      r.loggedBy,
      r.phase || NO_PHASE,
      r.subtask,
      r.note,
      input.reference,
      input.subject,
      input.company,
    ]
      .map(csvField)
      .join(','),
  );
  // A byte-order mark so Excel reads the file as UTF-8.
  return '﻿' + [header.join(','), ...lines].join('\r\n') + '\r\n';
}

/** A PDF with the company's total and the totals by agent and phase, then every entry. */
export function buildBillingPdf(input: BillingInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 48,
      info: { Title: `${input.reference} billing` },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const room = (needed: number) => {
      if (doc.y + needed > doc.page.height - doc.page.margins.bottom) doc.addPage();
    };
    const total = input.rows.reduce((t, r) => t + r.minutes, 0);
    const billable = input.rows.filter((r) => r.billable).reduce((t, r) => t + r.minutes, 0);

    doc
      .fillColor('#6b7280')
      .font('Helvetica')
      .fontSize(10)
      .text('Project billing report (internal)');
    doc.fillColor('#1f2937').font('Helvetica-Bold').fontSize(18).text(input.subject);
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#6b7280')
      .text(
        `${input.reference} · ${input.company} · ${input.generatedAt.toLocaleString('en-ZA', { timeZone: input.timeZone, dateStyle: 'medium', timeStyle: 'short' })}`,
      );
    doc.moveDown(0.8);
    doc
      .fillColor('#1f2937')
      .font('Helvetica-Bold')
      .fontSize(13)
      .text(`${input.company}: ${hours(total)} hours`);
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#6b7280')
      .text(`${hours(billable)} billable, ${hours(total - billable)} not billable`);

    const table = (title: string, rows: { name: string; minutes: number }[]) => {
      room(40 + rows.length * 14);
      doc.moveDown(0.8);
      doc.fillColor('#1f2937').font('Helvetica-Bold').fontSize(11).text(title);
      doc.font('Helvetica').fontSize(10);
      for (const r of rows) {
        const y = doc.y;
        doc.fillColor('#1f2937').text(r.name, left, y, { width: width - 80 });
        doc.text(hours(r.minutes), left + width - 70, y, { width: 70, align: 'right' });
      }
    };
    table(
      'Hours by agent',
      totalsBy(
        input.rows.filter((r) => r.agent),
        (r) => r.agent,
      ),
    );
    if (input.rows.some((r) => r.thirdParty)) {
      table(
        'Hours by third party',
        totalsBy(
          input.rows.filter((r) => r.thirdParty),
          (r) => r.thirdParty,
        ),
      );
    }
    table(
      'Hours by phase',
      totalsBy(input.rows, (r) => r.phase || NO_PHASE),
    );

    room(60);
    doc.moveDown(1);
    doc.fillColor('#1f2937').font('Helvetica-Bold').fontSize(11).text('Entries');
    doc.font('Helvetica').fontSize(9);
    for (const r of input.rows) {
      room(34);
      doc.moveDown(0.4);
      doc
        .fillColor('#1f2937')
        .text(
          `${r.date}  ${hours(r.minutes)} h  ${r.thirdParty || r.agent}  ·  ${r.phase || NO_PHASE}${r.subtask ? ` › ${r.subtask}` : ''}  ·  ${r.billable ? 'Billable' : 'Not billable'}${r.onSite ? ', on-site' : ''}`,
          left,
          doc.y,
          { width },
        );
      if (r.note) doc.fillColor('#6b7280').text(r.note, left + 12, doc.y, { width: width - 12 });
    }
    if (input.rows.length === 0)
      doc.fillColor('#6b7280').text('No time has been logged on this project.');
    doc.end();
  });
}
