import { DEFAULT_ACCENT, type ProjectPlan } from '@supportmain/shared';
import PDFDocument from 'pdfkit';

export interface PlanReportInput {
  reference: string;
  subject: string;
  company: string | null;
  status: string;
  assignee: string | null;
  dueAt: Date | null;
  /** The organisation's time zone, for dates and times. */
  timeZone: string;
  generatedAt: Date;
  plan: ProjectPlan;
  /** The install's accent colour for the bars and ticks; the original teal when none is set. */
  accent?: string | null;
}

const INK = '#1f2937';
const MUTED = '#6b7280';
const LINE = '#d1d5db';
const TRACK = '#e5e7eb';

/** Formats a due day (YYYY-MM-DD) and optional time (HH:MM) for the report. */
export function dueText(date: string | null, time: string | null): string {
  if (!date) return '';
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString('en-ZA', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return time ? `${day} ${time}` : day;
}

/**
 * The progress report for a project ticket: customer,
 * overall progress, each phase with its subtasks, owners and due dates. It holds nothing from
 * the conversation or internal notes, so the customer's account manager can send it as it is.
 */
export function buildPlanReport(input: PlanReportInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 48,
      info: { Title: `${input.reference} progress report` },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const accent = input.accent ?? DEFAULT_ACCENT;
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const fmt = (d: Date) =>
      d.toLocaleString('en-ZA', {
        timeZone: input.timeZone,
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    const bar = (x: number, y: number, w: number, percent: number) => {
      doc.rect(x, y, w, 8).fill(TRACK);
      if (percent > 0) doc.rect(x, y, (w * percent) / 100, 8).fill(accent);
    };
    const room = (needed: number) => {
      if (doc.y + needed > doc.page.height - doc.page.margins.bottom) doc.addPage();
    };

    doc.fillColor(MUTED).font('Helvetica').fontSize(10).text('Project progress report');
    doc.moveDown(0.2);
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text(input.subject);
    doc.moveDown(0.3);
    doc.fillColor(MUTED).font('Helvetica').fontSize(10);
    const facts: [string, string][] = [
      ['Reference', input.reference],
      ['Customer', input.company ?? '—'],
      ['Status', input.status],
      ['Project lead', input.assignee ?? 'Not assigned yet'],
      ['Due', input.dueAt ? fmt(input.dueAt) : '—'],
      ['Report date', fmt(input.generatedAt)],
    ];
    for (const [k, v] of facts) {
      const y = doc.y;
      doc.fillColor(MUTED).text(k, left, y, { width: 90 });
      doc.fillColor(INK).text(v, left + 95, y, { width: width - 95 });
    }
    doc.moveDown(0.8);

    const { plan } = input;
    doc
      .fillColor(INK)
      .font('Helvetica-Bold')
      .fontSize(12)
      .text(`Overall progress: ${plan.percent}%`);
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor(MUTED)
      .text(`${plan.done} of ${plan.total} subtasks done`);
    bar(left, doc.y + 4, width, plan.percent);
    doc.y += 22;

    if (plan.phases.length === 0) {
      doc.fillColor(MUTED).fontSize(10).text('No phases have been planned yet.');
    }
    plan.phases.forEach((phase, index) => {
      room(60);
      doc.moveDown(0.6);
      const percent = phase.total === 0 ? 0 : Math.round((phase.done / phase.total) * 100);
      doc
        .fillColor(INK)
        .font('Helvetica-Bold')
        .fontSize(12)
        .text(`${index + 1}. ${phase.name}`, left, doc.y, { continued: true })
        .font('Helvetica')
        .fillColor(phase.complete ? accent : MUTED)
        .fontSize(10)
        .text(`   ${phase.complete ? 'Done' : `${percent}%`} (${phase.done}/${phase.total})`);
      bar(left, doc.y + 3, width, percent);
      doc.y += 16;
      for (const t of phase.subtasks) {
        room(22);
        const y = doc.y;
        doc
          .lineWidth(0.8)
          .rect(left, y + 1, 9, 9)
          .stroke(t.done ? accent : MUTED);
        if (t.done) {
          doc
            .moveTo(left + 2, y + 5.5)
            .lineTo(left + 4, y + 8)
            .lineTo(left + 7.5, y + 3)
            .stroke(accent);
        }
        const who = t.owner?.displayName ?? t.ownerExternal ?? '';
        const due = dueText(t.dueDate, t.dueTime);
        const meta = [who, due && `due ${due}`].filter(Boolean).join('  ·  ');
        doc
          .fillColor(t.done ? MUTED : INK)
          .font('Helvetica')
          .fontSize(10)
          .text(t.title, left + 16, y, { width: width - 16 - 190 });
        const after = doc.y;
        doc.fillColor(MUTED).text(meta, left + width - 185, y, { width: 185, align: 'right' });
        doc.y = Math.max(after, doc.y) + 3;
        doc
          .moveTo(left, doc.y - 1)
          .lineTo(left + width, doc.y - 1)
          .lineWidth(0.4)
          .stroke(LINE);
      }
      if (phase.subtasks.length === 0) {
        doc
          .fillColor(MUTED)
          .fontSize(10)
          .text('No subtasks yet.', left + 16);
      }
    });
    doc.end();
  });
}
