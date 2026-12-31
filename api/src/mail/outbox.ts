import type { PoolClient } from 'pg';
import { currentReference } from '../tickets/references';
import {
  agentName,
  fontStack,
  renderHtmlTemplate,
  replyHtml,
  signatureHtml,
  wrapInFont,
} from './html';
import { effectiveSignature } from './signatures';
import { htmlToText, isBlocked, isEmailAddress, renderTemplate, ticketSubject } from './parse';

export interface MailSettingsRow {
  enabled: boolean;
  mailboxAddress: string | null;
  defaultTypeId: string | null;
  signature: string | null;
  replyFontId: string | null;
  readFrom: Date | null;
  autoReplyEnabled: boolean;
  autoReplySubject: string | null;
  autoReplyBody: string | null;
  resolvedNoteBody: string | null;
  feedbackUrl: string | null;
  noResponseEnabled: boolean;
  noResponseSubject: string | null;
  noResponseBody: string | null;
}

export async function loadMailSettings(client: PoolClient): Promise<MailSettingsRow | null> {
  const { rows } = await client.query<MailSettingsRow>(
    `SELECT enabled, mailbox_address AS "mailboxAddress", default_type_id AS "defaultTypeId",
            signature, reply_font_id AS "replyFontId", read_from AS "readFrom", auto_reply_enabled AS "autoReplyEnabled",
            auto_reply_subject AS "autoReplySubject", auto_reply_body AS "autoReplyBody",
            resolved_note_body AS "resolvedNoteBody", feedback_url AS "feedbackUrl",
            no_response_enabled AS "noResponseEnabled", no_response_subject AS "noResponseSubject",
            no_response_body AS "noResponseBody"
     FROM mail_settings`,
  );
  return rows[0] ?? null;
}

/** Mail is on only when an admin has switched it on and given the mailbox's address. */
export function mailIsOn(
  settings: MailSettingsRow | null,
): settings is MailSettingsRow & { mailboxAddress: string } {
  return !!settings && settings.enabled && !!settings.mailboxAddress;
}

/** What {{agent}} says in the automatic answer, which no agent has written. */
export const AUTO_REPLY_SIGNER = 'The support team';

/** An automatic answer is not sent to the same address more than once in this many minutes. */
const AUTO_REPLY_GAP_MINUTES = 10;
/** And never more than this many in an hour across the whole organisation. */
const AUTO_REPLY_PER_HOUR = 60;

/** What a stranger typed, made safe to repeat in an email: no links, no line breaks, short. */
export function plainEcho(text: string): string {
  return text
    .slice(0, 1000)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\b(?:https?:\/\/|www\.)\S*/gi, '')
    .replace(/\S+\.(?:com|net|org|co|za|io|ru|xyz|top)\b\S*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

/**
 * Queues the automatic answer to a new ticket. It uses the admin's template, with the ticket
 * number and customer name filled in, and counts as the ticket's first response once sent.
 * Does nothing if mail is off or the same address was answered a moment ago.
 */
export async function queueAutoReply(
  client: PoolClient,
  input: {
    organisationId: string;
    workItemId: string;
    reference: string;
    subject: string;
    to: string;
    customerName: string;
    template: { subject: string; body: string };
  },
): Promise<boolean> {
  if (!isEmailAddress(input.to)) return false;
  // An organisation-wide cap, so forged senders can't turn the mailbox into a spam cannon.
  const hour = await client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM mail_outbox WHERE kind = 'auto_reply' AND created_at > now() - interval '1 hour'",
  );
  if (hour.rows[0]!.n >= AUTO_REPLY_PER_HOUR) return false;
  const recent = await client.query(
    `SELECT 1 FROM mail_outbox
     WHERE kind = 'auto_reply' AND $1 = ANY(to_addresses)
       AND created_at > now() - make_interval(mins => $2)`,
    [input.to, AUTO_REPLY_GAP_MINUTES],
  );
  if (recent.rowCount) return false;
  const values = {
    ticket: input.reference,
    customer: plainEcho(input.customerName) || 'there',
    subject: plainEcho(input.subject),
    // No agent has written this yet.
    agent: AUTO_REPLY_SIGNER,
  };
  // The template is HTML (pasted from Outlook, say); older plain-text ones are shown as lines.
  const filled = signatureHtml(renderHtmlTemplate(signatureHtml(input.template.body), values));
  const font = await client.query<{ name: string; style: string }>(
    `SELECT f.name, f.style FROM mail_settings m JOIN mail_fonts f ON f.id = m.reply_font_id`,
  );
  const stack = font.rows[0] ? fontStack(font.rows[0].name, font.rows[0].style) : null;
  await client.query(
    `INSERT INTO mail_outbox (organisation_id, work_item_id, kind, to_addresses, subject, body,
                              body_html)
     VALUES ($1, $2, 'auto_reply', $3, $4, $5, $6)`,
    [
      input.organisationId,
      input.workItemId,
      [input.to],
      ticketSubject(input.reference, renderTemplate(input.template.subject, values)),
      htmlToText(filled),
      wrapInFont(filled, stack),
    ],
  );
  return true;
}

/**
 * Queues an agent's public reply to go out by email to the customer and anyone copied in.
 * Called in the same transaction that saves the reply, so the two stand or fall together.
 * Project tickets, cancelled tickets and tickets with no customer email are not emailed, and
 * nothing is queued while mail is off. Returns whether an email was queued.
 */
export async function queueReplyEmail(
  client: PoolClient,
  input: {
    organisationId: string;
    workItemId: string;
    messageId: string;
    authorName: string;
    /** Whose signature ends the mail: the person's own, their group's, or the organisation's. */
    authorUserId: string;
  },
): Promise<boolean> {
  const settings = await loadMailSettings(client);
  if (!mailIsOn(settings)) return false;
  const { rows } = await client.query<{
    subject: string;
    status: string;
    kind: string;
    email: string | null;
    body: string;
  }>(
    `SELECT w.subject, w.status::text AS status, t.kind::text AS kind, r.email,
            (SELECT body FROM messages WHERE id = $2) AS body
     FROM work_items w JOIN tickets t ON t.work_item_id = w.id
     LEFT JOIN requesters r ON r.id = w.requester_id AND r.erased_at IS NULL
     WHERE w.id = $1`,
    [input.workItemId, input.messageId],
  );
  const t = rows[0];
  if (!t || t.kind !== 'service' || t.status === 'cancelled' || !t.email) return false;
  const cc = await client.query<{ email: string }>(
    'SELECT email FROM ticket_cc WHERE work_item_id = $1 ORDER BY created_at, email',
    [input.workItemId],
  );
  const mailbox = settings.mailboxAddress.toLowerCase();
  const to = t.email.toLowerCase();
  if (to === mailbox) return false;
  const copied = [
    ...new Set(cc.rows.map((r) => r.email.toLowerCase()).filter((e) => e !== mailbox && e !== to)),
  ];
  const agent = agentName(input.authorName);
  // Without a signature, the reply ends with the agent's name; with one, the signature decides
  // (it can use {{agent}}).
  const signature = (await effectiveSignature(client, input.authorUserId, settings.signature)).html;
  const fontRow = settings.replyFontId
    ? await client.query<{ name: string; style: string }>(
        'SELECT name, style FROM mail_fonts WHERE id = $1',
        [settings.replyFontId],
      )
    : null;
  const font = fontRow?.rows[0] ? fontStack(fontRow.rows[0].name, fontRow.rows[0].style) : null;
  const { html, text } = replyHtml({ body: t.body, signature, agent, font });
  await client.query(
    `INSERT INTO mail_outbox (organisation_id, work_item_id, message_id, kind, to_addresses,
                              cc_addresses, subject, body, body_html)
     VALUES ($1, $2, $3, 'reply', $4, $5, $6, $7, $8)`,
    [
      input.organisationId,
      input.workItemId,
      input.messageId,
      [to],
      copied,
      ticketSubject(await currentReference(client, input.workItemId), t.subject),
      text,
      html,
    ],
  );
  return true;
}

/** The values a closing note can use. */
function closingValues(
  settings: MailSettingsRow,
  input: { reference: string; customer: string; subject: string; agent: string },
): Record<string, string> {
  return {
    ticket: input.reference,
    customer: plainEcho(input.customer) || 'there',
    subject: plainEcho(input.subject),
    agent: input.agent,
    feedback_link: settings.feedbackUrl ?? '',
  };
}

/**
 * The note put in the reply box when an agent resolves a ticket: the
 * admin's template with this ticket's details and the agent's name. Plain text the agent can
 * edit. Null when no template is set.
 */
export async function resolvedNoteFor(
  client: PoolClient,
  workItemId: string,
  agentDisplayName: string,
): Promise<string | null> {
  const settings = await loadMailSettings(client);
  const template = settings?.resolvedNoteBody?.trim();
  if (!settings || !template) return null;
  const { rows } = await client.query<{
    subject: string;
    name: string | null;
    email: string | null;
  }>(
    `SELECT w.subject, r.display_name AS name, r.email::text AS email
     FROM work_items w LEFT JOIN requesters r ON r.id = w.requester_id AND r.erased_at IS NULL WHERE w.id = $1`,
    [workItemId],
  );
  const t = rows[0];
  if (!t) return null;
  const values = closingValues(settings, {
    reference: await currentReference(client, workItemId),
    customer: t.name ?? t.email ?? '',
    subject: t.subject,
    agent: agentName(agentDisplayName),
  });
  return renderTemplate(template, values);
}

/**
 * Sends the Closed - No Response note to the customer when a service ticket is closed that
 * way, if the admin switched it on. Called in the same transaction
 * as the status change; once per ticket. Returns whether an email was queued.
 */
export async function queueNoResponseNote(
  client: PoolClient,
  input: { organisationId: string; workItemId: string },
): Promise<boolean> {
  const settings = await loadMailSettings(client);
  if (!mailIsOn(settings) || !settings.noResponseEnabled) return false;
  const subject = settings.noResponseSubject?.trim();
  const body = settings.noResponseBody?.trim();
  if (!subject || !body) return false;
  const { rows } = await client.query<{
    subject: string;
    kind: string;
    name: string | null;
    email: string | null;
  }>(
    `SELECT w.subject, t.kind::text AS kind, r.display_name AS name, r.email::text AS email
     FROM work_items w JOIN tickets t ON t.work_item_id = w.id
     LEFT JOIN requesters r ON r.id = w.requester_id AND r.erased_at IS NULL WHERE w.id = $1`,
    [input.workItemId],
  );
  const t = rows[0];
  if (!t || t.kind !== 'service' || !t.email || !isEmailAddress(t.email)) return false;
  const to = t.email.toLowerCase();
  if (to === settings.mailboxAddress.toLowerCase()) return false;
  const already = await client.query(
    // Once per close: after a customer's reply reopens it, closing it again tells them again.
    `SELECT 1 FROM mail_outbox WHERE work_item_id = $1 AND kind = 'closing'
     AND created_at > COALESCE(
       (SELECT max(occurred_at) FROM work_item_events
        WHERE work_item_id = $1 AND change = 'status' AND to_value = '"reopened"'), '-infinity')`,
    [input.workItemId],
  );
  if (already.rowCount) return false;
  const reference = await currentReference(client, input.workItemId);
  const values = closingValues(settings, {
    reference,
    customer: t.name ?? t.email,
    subject: t.subject,
    agent: AUTO_REPLY_SIGNER,
  });
  const filled = signatureHtml(renderHtmlTemplate(signatureHtml(body), values));
  const font = await client.query<{ name: string; style: string }>(
    'SELECT f.name, f.style FROM mail_settings m JOIN mail_fonts f ON f.id = m.reply_font_id',
  );
  const stack = font.rows[0] ? fontStack(font.rows[0].name, font.rows[0].style) : null;
  const blocks = (
    await client.query<{ pattern: string }>('SELECT pattern FROM mail_blocks')
  ).rows.map((r) => r.pattern);
  if (isBlocked(to, blocks)) return false;
  const copied = await client.query<{ email: string }>(
    'SELECT email FROM ticket_cc WHERE work_item_id = $1 ORDER BY created_at, email',
    [input.workItemId],
  );
  await client.query(
    `INSERT INTO mail_outbox (organisation_id, work_item_id, kind, to_addresses, cc_addresses,
                              subject, body, body_html)
     VALUES ($1, $2, 'closing', $3, $4, $5, $6, $7)`,
    [
      input.organisationId,
      input.workItemId,
      [to],
      copied.rows
        .map((r) => r.email.toLowerCase())
        .filter(
          (e) => e !== to && e !== settings.mailboxAddress.toLowerCase() && !isBlocked(e, blocks),
        ),
      ticketSubject(reference, renderTemplate(subject, values)),
      htmlToText(filled),
      wrapInFont(filled, stack),
    ],
  );
  return true;
}
