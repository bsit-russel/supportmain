import type { PoolClient } from 'pg';
import { recordAudit } from '../audit/audit';
import { recordChanges } from '../tickets/history';
import {
  assignReference,
  currentReference,
  findByReference,
  formatReference,
} from '../tickets/references';
import { companyForEmail, findOrCreateRequester } from '../tickets/requesters';
import { canOpenTicket, followerIds } from '../tickets/watchers';
import { setTicketTags } from '../tickets/tickets.service';
import { settleSite } from '../tickets/sites';
import { syncTicketSla } from '../sla/sla';
import type { InboundMail } from './connector';
import {
  bodyText,
  cleanMessageId,
  ignoredReason,
  isBlocked,
  isEmailAddress,
  parseIdList,
  subjectReference,
  withoutQuotedReply,
  type IgnoredReason,
} from './parse';
import { queueAutoReply } from './outbox';
import { escapeHtml, sanitiseMailHtml, trimQuotedHtml } from './html';

/** Longest raw email HTML that is turned into a stored copy, in characters. */
const MAX_RAW_HTML = 1_500_000;

/** A file from the email that was saved to storage before the database work began. */
export interface StoredAttachment {
  name: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  /** 'pending' when the virus scanner could not be reached (no downloads until it passes). */
  scanStatus: 'clean' | 'pending';
}

export interface InboundContext {
  organisationId: string;
  /** The support mailbox's own address: mail from it is never turned into a ticket. */
  mailboxAddress: string;
  defaultTypeId: string | null;
  autoReply: { enabled: boolean; subject: string; body: string };
  attachments: StoredAttachment[];
  /** Files that were left out (too big, or not allowed), mentioned in the message. */
  skipped: string[];
  /** Small inline pictures from the email by Content-ID, as data: addresses for its HTML. */
  inlineImages?: Record<string, string>;
}

export type InboundOutcome =
  | { kind: 'duplicate' }
  | { kind: 'ignored'; reason: IgnoredReason | 'blocked' | 'own_mailbox' }
  /** Over the hourly limit on new tickets: left in the mailbox for a person to read. */
  | { kind: 'limited'; from: string }
  | {
      kind: 'ticket';
      ticketId: string;
      reference: string;
      subject: string;
      unknownSender: boolean;
      /** Set when it follows up a closed ticket. */
      followUpOf: { id: string; reference: string; followers: string[] } | null;
    }
  | {
      kind: 'reply';
      ticketId: string;
      reference: string;
      subject: string;
      senderName: string;
      followers: string[];
    };

const MAX_BODY = 50_000;
const MAX_SUBJECT = 300;
/**
 * The most new tickets email can open in an hour, from one sender and altogether, so a flood
 * of mail can't use up the day's ticket numbers (9 999).
 */
export const NEW_TICKETS_PER_SENDER_HOUR = 30;
export const NEW_TICKETS_PER_HOUR = 200;
/** The most people an incoming email can put on a ticket (the same limit as for agents). */
const MAX_COPIED_IN = 10;
const CLOSED = ['resolved', 'closed_no_response', 'merged', 'cancelled'];
/** A customer's reply moves these to In progress. */
const WAKE_ON_REPLY = ['new', 'pending', 'on_hold'];
/** Closed tickets a customer's answer brings back; others stay closed. */
const REOPENS = ['resolved', 'closed_no_response'];

/** The Message-ID we file an email under; made up from the mailbox's ID if the sender left it out. */
export function mailKey(mail: Pick<InboundMail, 'internetMessageId' | 'providerId'>): string {
  const own = mail.internetMessageId ? cleanMessageId(mail.internetMessageId) : '';
  return own || `no-id-${cleanMessageId(mail.providerId)}@generated.invalid`;
}

export async function recordIgnored(
  client: PoolClient,
  organisationId: string,
  mail: Pick<InboundMail, 'internetMessageId' | 'providerId' | 'from'>,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO mail_messages (organisation_id, internet_message_id, provider_id, direction,
                                kind, ignored_reason, from_address)
     VALUES ($1, $2, $3, 'in', 'ignored', $4, $5) ON CONFLICT DO NOTHING`,
    [organisationId, mailKey(mail), mail.providerId, reason, mail.from.address.toLowerCase()],
  );
}

/** The addresses an email was sent to or copied to, without ours, the sender's, or anything odd. */
export function otherRecipients(mail: InboundMail, exclude: readonly string[]): string[] {
  const skip = new Set(exclude.map((a) => a.toLowerCase()));
  const seen = new Set<string>();
  const result: string[] = [];
  for (const a of [...mail.to, ...mail.cc]) {
    const address = a.address.trim().toLowerCase();
    if (!isEmailAddress(address) || skip.has(address) || seen.has(address)) continue;
    seen.add(address);
    result.push(address);
  }
  return result;
}

/**
 * Puts the other people on the email on the ticket, so they get its replies, up to the limit;
 * the rest are returned to be named in the message.
 */
async function addCc(
  client: PoolClient,
  organisationId: string,
  workItemId: string,
  mail: InboundMail,
  exclude: readonly string[],
  blocks: readonly string[],
): Promise<{ added: number; held: string[] }> {
  const names = new Map(
    [...mail.to, ...mail.cc].map((a) => [a.address.trim().toLowerCase(), a.name] as const),
  );
  const existing = await client.query<{ email: string }>(
    'SELECT lower(email::text) AS email FROM ticket_cc WHERE work_item_id = $1',
    [workItemId],
  );
  const onTicket = new Set(existing.rows.map((r) => r.email));
  const held: string[] = [];
  let added = 0;
  for (const address of otherRecipients(mail, exclude)) {
    if (onTicket.has(address) || isBlocked(address, blocks)) continue;
    if (onTicket.size >= MAX_COPIED_IN) {
      held.push(address);
      continue;
    }
    await client.query(
      `INSERT INTO ticket_cc (organisation_id, work_item_id, email, display_name)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [organisationId, workItemId, address, names.get(address)?.trim() || null],
    );
    onTicket.add(address);
    added += 1;
  }
  return { added, held };
}

/** The line that tells the agent who else was on an email but was not copied in. */
function heldNote(held: readonly string[]): string[] {
  if (held.length === 0) return [];
  const shown = held.slice(0, MAX_COPIED_IN).join(', ');
  const more = held.length > MAX_COPIED_IN ? ` and ${held.length - MAX_COPIED_IN} more` : '';
  return [
    `[Also sent to: ${shown}${more}. Not added to Cc: add them in the reply box if they should get replies.]`,
  ];
}

interface Thread {
  id: string;
  status: string;
  kind: 'service' | 'project';
  subject: string;
  requesterEmail: string | null;
  reference: string;
}

/**
 * A merged ticket's mail belongs to the ticket it was merged into (several merges in a row lead
 * to the last one). Shared lock: a merge in progress finishes first, so mail never lands on the
 * old ticket.
 */
async function followMerge(client: PoolClient, start: string): Promise<string> {
  let id = start;
  for (let hops = 0; hops < 10; hops++) {
    const next = await client.query<{ merged_into_id: string | null }>(
      'SELECT merged_into_id FROM tickets WHERE work_item_id = $1 FOR SHARE',
      [id],
    );
    if (!next.rows[0]?.merged_into_id) break;
    id = next.rows[0].merged_into_id;
  }
  return id;
}

async function loadThread(client: PoolClient, start: string): Promise<Thread | null> {
  const id = await followMerge(client, start);
  const { rows } = await client.query<Thread>(
    `SELECT w.id, w.status::text AS status, t.kind::text AS kind, w.subject,
            r.email AS "requesterEmail"
     FROM work_items w JOIN tickets t ON t.work_item_id = w.id
     LEFT JOIN requesters r ON r.id = w.requester_id
     WHERE w.id = $1
     -- Locked, so an agent cancelling or closing it can't change it under us.
     FOR UPDATE OF w`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, reference: await currentReference(client, id) };
}
/**
 * The ticket an email belongs to: by the email's own reply headers first, then by the number in
 * its subject. A reply header names an email the sender must have received, so a colleague of
 * the requester may use it; a subject number can be guessed, so on a service ticket only the
 * people already on it may. A project ticket belongs to its company, so either way will do.
 */
async function findThread(
  client: PoolClient,
  mail: InboundMail,
  senderEmail: string,
  senderCompany: string | null,
): Promise<Thread | null> {
  const ids = [
    ...(mail.inReplyTo ? parseIdList(mail.inReplyTo) : []),
    ...mail.references.flatMap((r) => parseIdList(r)),
  ].reverse();
  if (ids.length) {
    const { rows } = await client.query<{ work_item_id: string; internet_message_id: string }>(
      `SELECT work_item_id, internet_message_id FROM mail_messages
       WHERE internet_message_id = ANY($1) AND work_item_id IS NOT NULL`,
      [ids],
    );
    // The most recent email of the conversation that we know about.
    for (const id of ids) {
      const hit = rows.find((r) => r.internet_message_id === id);
      if (!hit) continue;
      // Whether the sender belongs is judged on the ticket the mail would land on.
      const target = await followMerge(client, hit.work_item_id);
      if (await belongsTo(client, target, senderEmail, senderCompany, true)) {
        return loadThread(client, target);
      }
    }
  }
  const ref = subjectReference(mail.subject);
  if (!ref) return null;
  const found = await findByReference(client, ref);
  if (!found) return null;
  const target = await followMerge(client, found.workItemId);
  return (await belongsTo(client, target, senderEmail, senderCompany, false))
    ? loadThread(client, target)
    : null;
}

/**
 * Whether the sender is already part of the ticket: its requester, someone copied in or named
 * as a contact, someone of a project ticket's company, or (with `colleagues`) a colleague of
 * the requester. A message ID or a
 * number in a subject can be copied or typed by anyone, so only these people can write into a
 * ticket (and be copied on its replies).
 */
async function belongsTo(
  client: PoolClient,
  workItemId: string,
  senderEmail: string,
  senderCompany: string | null,
  colleagues: boolean,
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_items w LEFT JOIN requesters r ON r.id = w.requester_id
     WHERE w.id = $1
       AND (r.email = $2
            OR EXISTS (SELECT 1 FROM ticket_cc c WHERE c.work_item_id = w.id AND c.email = $2)
            OR ($3::uuid IS NOT NULL AND $4::boolean AND r.company_id = $3::uuid)
            -- A project ticket belongs to a company and has mail contacts, not always a requester.
            OR ($3::uuid IS NOT NULL
                AND EXISTS (SELECT 1 FROM tickets t
                            WHERE t.work_item_id = w.id AND t.company_id = $3::uuid
                              AND ($4::boolean OR t.kind = 'project')))
            OR EXISTS (SELECT 1 FROM ticket_contacts tc JOIN requesters cr ON cr.id = tc.requester_id
                       WHERE tc.work_item_id = w.id AND cr.email = $2))`,
    [workItemId, senderEmail, senderCompany, colleagues],
  );
  return rows.length > 0;
}

/**
 * Copies in the people on a reply to an existing ticket, so a customer can bring in a third
 * party by adding them to the email. Only confirmed senders already on the ticket get this far.
 * The history says how many were added (never addresses: it can't be erased); any over the
 * limit are named in the message.
 */
async function copyOthers(
  client: PoolClient,
  organisationId: string,
  thread: Thread,
  mail: InboundMail,
  from: string,
  mailboxAddress: string,
  blocks: readonly string[],
): Promise<string[]> {
  const { added, held } = await addCc(
    client,
    organisationId,
    thread.id,
    mail,
    [mailboxAddress, thread.requesterEmail ?? '', from],
    blocks,
  );
  if (added > 0) {
    await recordChanges(client, organisationId, thread.id, null, [
      { change: 'cc', from: 0, to: added },
    ]);
  }
  return heldNote(held);
}

/**
 * Who hears that a customer wrote again after their ticket closed: the people following it
 * and, when nobody is assigned, the ticket's team lead, or the coordinators if the team has no
 * lead. Only people who may open the ticket are told.
 */
export async function followUpRecipients(
  client: PoolClient,
  workItemId: string,
): Promise<string[]> {
  const ids = new Set(await followerIds(client, workItemId));
  const ticket = await client.query<{ assignee: string | null; team: string | null }>(
    'SELECT assignee_user_id AS assignee, team_node_id AS team FROM work_items WHERE id = $1',
    [workItemId],
  );
  if (!ticket.rows[0]?.assignee) {
    for (const role of ['team_lead', 'coordinator']) {
      const { rows } = await client.query<{ user_id: string }>(
        `WITH RECURSIVE up AS (
           SELECT id, parent_id FROM tree_nodes WHERE id = $1
           UNION ALL
           SELECT n.id, n.parent_id FROM tree_nodes n JOIN up ON n.id = up.parent_id
         )
         SELECT DISTINCT g.user_id FROM role_grants g
         JOIN users u ON u.id = g.user_id AND u.status = 'active'
         WHERE g.role::text = $2
           AND (g.node_id IN (SELECT id FROM up)
                OR ($1::uuid IS NULL AND g.role::text = 'coordinator'))`,
        [ticket.rows[0]?.team ?? null, role],
      );
      const may: string[] = [];
      for (const r of rows)
        if (await canOpenTicket(client, r.user_id, workItemId)) may.push(r.user_id);
      if (may.length > 0) {
        may.forEach((id) => ids.add(id));
        break;
      }
    }
  }
  return [...ids];
}

async function releaseIfGone(client: PoolClient, org: string, workItemId: string): Promise<void> {
  const { rows } = await client.query<{ id: string; name: string }>(
    `UPDATE work_items w SET assignee_user_id = NULL, scheduled_start = NULL, scheduled_end = NULL,
         schedule_on_site = false, schedule_remind_minutes = NULL, schedule_reminded_for = NULL
     FROM users u
     WHERE w.id = $1 AND u.id = w.assignee_user_id AND u.status IN ('disabled', 'deleted')
     RETURNING u.id, u.display_name AS name`,
    [workItemId],
  );
  if (!rows[0]) return;
  await recordChanges(client, org, workItemId, null, [
    { change: 'assignee', from: { id: rows[0].id, name: rows[0].name }, to: null },
  ]);
}

async function defaultType(client: PoolClient, chosen: string | null): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM ticket_types
     WHERE retired_at IS NULL AND NOT is_project
     ORDER BY (id = $1::uuid) DESC, (name = 'Service request') DESC, position LIMIT 1`,
    [chosen],
  );
  return rows[0]?.id ?? null;
}

/**
 * The email's HTML as it is kept for showing: small inline pictures put in as data, the quoted
 * earlier mail cut off when the text was trimmed too, and everything cleaned. Null when the
 * email had no HTML or it is too big to keep (the plain text is always kept).
 */
function storedHtml(ctx: InboundContext, mail: InboundMail, trimmed: boolean): string | null {
  // An enormous email keeps only its text copy (the matching below must stay cheap).
  if (!mail.html?.trim() || mail.html.length > MAX_RAW_HTML) return null;
  try {
    let html = mail.html;
    // One picture referred to over and over must not multiply into gigabytes.
    let added = 0;
    const images = ctx.inlineImages ?? {};
    html = html.replace(
      /(\bsrc\s*=\s*["'])cid:([^"']{1,300})(["'])/gi,
      (whole, a: string, cid: string, b: string) => {
        let key = cid;
        try {
          key = decodeURIComponent(cid);
        } catch {
          // Not valid percent-encoding: use it as written.
        }
        const data = images[key.replace(/^<|>$/g, '')];
        if (!data || added + data.length > MAX_RAW_HTML * 2) return whole;
        added += data.length;
        return `${a}${data}${b}`;
      },
    );
    if (trimmed) {
      // If no marker shows where the quote starts the whole HTML is kept: the formatting and
      // signature matter more, and "Show as plain text" gives the trimmed text.
      html = trimQuotedHtml(html);
    }
    if (ctx.skipped.length) {
      html += `<p>[Not saved: ${ctx.skipped.map((n) => escapeHtml(n)).join(', ')}]</p>`;
    }
    return sanitiseMailHtml(html);
  } catch {
    return null;
  }
}

async function insertMessage(
  client: PoolClient,
  ctx: InboundContext,
  workItemId: string,
  requesterId: string,
  text: string,
  html: string | null = null,
  notes: readonly string[] = [],
  senderVerified = false,
): Promise<string> {
  let body = text.slice(0, MAX_BODY);
  for (const note of notes) body += `${body ? '\n\n' : ''}${note}`;
  if (ctx.skipped.length) {
    body += `${body ? '\n\n' : ''}[Not saved: ${ctx.skipped.join(', ')}]`;
  }
  if (!body) body = '(no message text)';
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO messages (organisation_id, work_item_id, kind, author_requester_id, body, body_html,
                           sender_verified)
     VALUES ($1, $2, 'reply', $3, $4, $5, $6) RETURNING id`,
    [
      ctx.organisationId,
      workItemId,
      requesterId,
      body,
      html === null ? null : html + notes.map((n) => `<p>${escapeHtml(n)}</p>`).join(''),
      senderVerified,
    ],
  );
  const id = rows[0]!.id;
  for (const a of ctx.attachments) {
    await client.query(
      `INSERT INTO attachments (organisation_id, message_id, file_name, content_type, size_bytes,
                                sha256, storage_key, scan_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        ctx.organisationId,
        id,
        a.name,
        a.contentType,
        a.sizeBytes,
        a.sha256,
        a.storageKey,
        a.scanStatus,
      ],
    );
  }
  return id;
}

async function recordMail(
  client: PoolClient,
  ctx: InboundContext,
  mail: InboundMail,
  workItemId: string,
  messageId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO mail_messages (organisation_id, internet_message_id, provider_id, direction,
                                kind, work_item_id, message_id, from_address)
     VALUES ($1, $2, $3, 'in', 'message', $4, $5, $6)`,
    [
      ctx.organisationId,
      mailKey(mail),
      mail.providerId,
      workItemId,
      messageId,
      mail.from.address.toLowerCase(),
    ],
  );
}

/**
 * The cheap checks that come before any ticket work (and before any file is saved): already
 * seen, from our own mailbox, written by a machine, or from a blocked sender. Such mail is
 * recorded and set aside. Returns what happened, or null when the email should become ticket work.
 */
export async function screenInbound(
  client: PoolClient,
  ctx: Pick<InboundContext, 'organisationId' | 'mailboxAddress'>,
  mail: InboundMail,
): Promise<InboundOutcome | null> {
  const org = ctx.organisationId;
  const seen = await client.query('SELECT 1 FROM mail_messages WHERE internet_message_id = $1', [
    mailKey(mail),
  ]);
  if (seen.rowCount) {
    // A second copy of an email we have: noted under the mailbox's own id, so it isn't
    // fetched again on every read.
    await client.query(
      `INSERT INTO mail_messages (organisation_id, internet_message_id, provider_id, direction,
                                  kind, ignored_reason, from_address)
       SELECT $1, $2, $3, 'in', 'ignored', 'duplicate', $4
       WHERE NOT EXISTS (SELECT 1 FROM mail_messages WHERE direction = 'in' AND provider_id = $3)
       ON CONFLICT DO NOTHING`,
      [
        org,
        `${mailKey(mail)}#${mail.providerId}`,
        mail.providerId,
        mail.from.address.toLowerCase(),
      ],
    );
    return { kind: 'duplicate' };
  }
  const from = mail.from.address.trim().toLowerCase();
  if (!isEmailAddress(from) || from === ctx.mailboxAddress.toLowerCase()) {
    await recordIgnored(client, org, mail, 'own_mailbox');
    return { kind: 'ignored', reason: 'own_mailbox' };
  }
  const machine = ignoredReason(mail);
  if (machine) {
    await recordIgnored(client, org, mail, machine);
    return { kind: 'ignored', reason: machine };
  }
  const blocks = (
    await client.query<{ pattern: string }>('SELECT pattern FROM mail_blocks')
  ).rows.map((r) => r.pattern);
  if (isBlocked(from, blocks)) {
    await recordIgnored(client, org, mail, 'blocked');
    return { kind: 'ignored', reason: 'blocked' };
  }
  return null;
}

/**
 * A sender's count is kept apart for confirmed and unconfirmed mail, so forged mail can't use
 * up a real customer's allowance.
 */
async function overTicketLimit(
  client: PoolClient,
  from: string,
  senderVerified: boolean,
): Promise<boolean> {
  const { rows } = await client.query<{ all: number; sender: number }>(
    `SELECT count(*)::int AS all, count(*) FILTER (WHERE r.email = $1 AND EXISTS (
              SELECT 1 FROM messages m WHERE m.work_item_id = w.id
                AND m.author_requester_id = w.requester_id
                AND COALESCE(m.sender_verified, false) = $2))::int AS sender
     FROM tickets t JOIN work_items w ON w.id = t.work_item_id
     LEFT JOIN requesters r ON r.id = w.requester_id
     WHERE t.channel = 'email' AND w.created_at > now() - interval '1 hour'`,
    [from, senderVerified],
  );
  return rows[0]!.sender >= NEW_TICKETS_PER_SENDER_HOUR || rows[0]!.all >= NEW_TICKETS_PER_HOUR;
}

/**
 * Turns one email into ticket work, in one transaction: a new ticket, or a reply added to the
 * ticket it belongs to, or (when the ticket is already closed) a new ticket linked to it. Mail
 * written by machines and mail from blocked senders is set aside. Runs inside withOrganisation.
 * Anything to be told afterwards (bell notifications) is returned, not sent from here.
 */
export async function processInbound(
  client: PoolClient,
  ctx: InboundContext,
  mail: InboundMail,
): Promise<InboundOutcome> {
  const org = ctx.organisationId;
  const screened = await screenInbound(client, ctx, mail);
  if (screened) return screened;
  const from = mail.from.address.trim().toLowerCase();
  const blocks = (
    await client.query<{ pattern: string }>('SELECT pattern FROM mail_blocks')
  ).rows.map((r) => r.pattern);

  const senderCompany = await companyForEmail(client, from);
  let thread = await findThread(client, mail, from, senderCompany);
  // Anyone can type a From line. Mail the provider couldn't confirm never joins a ticket and
  // never copies anyone in: it starts its own, saying what it claimed to be about.
  let claimed: string | null = null;
  if (!mail.senderVerified && thread) {
    claimed = thread.reference;
    thread = null;
  }
  // A cancelled project ticket keeps no customer details and takes no more mail.
  if (thread?.kind === 'project' && thread.status === 'cancelled') thread = null;
  const continues =
    thread?.kind === 'project' ||
    (thread?.kind === 'service' &&
      (!CLOSED.includes(thread.status) || REOPENS.includes(thread.status)));
  if (!continues && (await overTicketLimit(client, from, mail.senderVerified))) {
    await recordIgnored(client, org, mail, 'ticket_limit');
    return { kind: 'limited', from };
  }
  const raw = bodyText(mail);
  const requester = await findOrCreateRequester(client, org, {
    email: from,
    displayName: mail.from.name,
  });

  // A project ticket: the email is a message in its conversation. Project tickets have no SLA
  // and no automatic status changes, and a reply must never start a service ticket.
  if (thread && thread.kind === 'project') {
    const text = withoutQuotedReply(raw);
    const messageId = await insertMessage(
      client,
      ctx,
      thread.id,
      requester.id,
      text,
      storedHtml(ctx, mail, text !== raw),
      await copyOthers(client, org, thread, mail, from, ctx.mailboxAddress, blocks),
      true,
    );
    await recordMail(client, ctx, mail, thread.id, messageId);
    await client.query('UPDATE work_items SET updated_at = now() WHERE id = $1', [thread.id]);
    return {
      kind: 'reply',
      ticketId: thread.id,
      reference: thread.reference,
      subject: thread.subject,
      senderName: requester.displayName ?? from,
      followers: await followerIds(client, thread.id),
    };
  }

  // A live or finished ticket: the email is the customer's next message on it, and a finished
  // one is reopened. Only a cancelled (or merged away) ticket makes a new one.
  if (
    thread &&
    thread.kind === 'service' &&
    (!CLOSED.includes(thread.status) || REOPENS.includes(thread.status))
  ) {
    const reopened = REOPENS.includes(thread.status);
    const text = withoutQuotedReply(raw);
    // Colleagues on the email, and the sender if they are not the requester, join the ticket.
    if (from !== thread.requesterEmail?.toLowerCase()) {
      await client.query(
        `INSERT INTO ticket_cc (organisation_id, work_item_id, email, display_name)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [org, thread.id, from, mail.from.name?.trim() || null],
      );
    }
    const messageId = await insertMessage(
      client,
      ctx,
      thread.id,
      requester.id,
      text,
      storedHtml(ctx, mail, text !== raw),
      await copyOthers(client, org, thread, mail, from, ctx.mailboxAddress, blocks),
      true,
    );
    await recordMail(client, ctx, mail, thread.id, messageId);
    // Someone who has since left or been switched off can't pick it up again, so a reopened
    // ticket of theirs goes back to the pool.
    if (reopened) await releaseIfGone(client, org, thread.id);
    const woken = WAKE_ON_REPLY.includes(thread.status);
    const next = reopened ? 'reopened' : woken ? 'open' : null;
    if (next) {
      await client.query(
        `UPDATE work_items SET status = $2::work_item_status, closed_at = NULL, updated_at = now()
         WHERE id = $1`,
        [thread.id, next],
      );
      await recordChanges(client, org, thread.id, null, [
        { change: 'status', from: thread.status, to: next },
      ]);
    } else {
      await client.query('UPDATE work_items SET updated_at = now() WHERE id = $1', [thread.id]);
    }
    await syncTicketSla(client, org, thread.id);
    return {
      kind: 'reply',
      ticketId: thread.id,
      reference: thread.reference,
      subject: thread.subject,
      senderName: requester.displayName ?? from,
      // A reopened ticket with nobody on it also reaches the team lead or the coordinators.
      followers: reopened
        ? await followUpRecipients(client, thread.id)
        : await followerIds(client, thread.id),
    };
  }

  // Otherwise a new ticket. If it answers a ticket that is closed, it is linked to it.
  const closedThread = thread && thread.kind === 'service' ? thread : null;
  const subject = (mail.subject.trim() || '(no subject)').slice(0, MAX_SUBJECT);
  const typeId = await defaultType(client, ctx.defaultTypeId);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO work_items (organisation_id, kind, subject, priority, requester_id)
     VALUES ($1, 'ticket', $2, 'medium', $3) RETURNING id`,
    [org, subject, requester.id],
  );
  const id = rows[0]!.id;
  await client.query(
    `INSERT INTO tickets (organisation_id, work_item_id, type_id, channel, kind, follow_up_of_id)
     VALUES ($1, $2, $3, 'email', 'service', $4)`,
    [org, id, typeId, closedThread?.id ?? null],
  );
  const reference = formatReference(await assignReference(client, org, id, 'T'));
  await settleSite(client, id);
  await setTicketTags(client, org, id, [], 'service');
  const firstText = closedThread ? withoutQuotedReply(raw) : raw;
  // Nobody is copied in on the word of a sender the provider couldn't confirm.
  const held = mail.senderVerified
    ? (await addCc(client, org, id, mail, [ctx.mailboxAddress, from], blocks)).held
    : otherRecipients(mail, [ctx.mailboxAddress, from]).filter((a) => !isBlocked(a, blocks));
  const notes = mail.senderVerified
    ? heldNote(held)
    : [
        `[Sender not verified: the mail provider could not confirm that this email came from ${from}.` +
          (claimed
            ? ` It refers to ticket #${claimed} but was not added to it. Check with the person before acting on it.]`
            : ' Check with the person before acting on anything sensitive.]'),
        ...heldNote(held),
      ];
  const messageId = await insertMessage(
    client,
    ctx,
    id,
    requester.id,
    firstText,
    storedHtml(ctx, mail, firstText !== raw),
    notes,
    mail.senderVerified,
  );
  await recordMail(client, ctx, mail, id, messageId);
  await recordAudit(client, org, {
    action: 'ticket.created',
    targetType: 'ticket',
    targetId: id,
    details: { reference, channel: 'email' },
  });
  await recordChanges(client, org, id, null, [
    {
      change: 'created',
      from: null,
      to: { reference, ...(closedThread ? { followUpOf: closedThread.reference } : {}) },
    },
  ]);
  await syncTicketSla(client, org, id);
  if (ctx.autoReply.enabled && ctx.autoReply.subject.trim() && ctx.autoReply.body.trim()) {
    await queueAutoReply(client, {
      organisationId: org,
      workItemId: id,
      reference,
      subject,
      to: from,
      customerName: requester.displayName ?? from,
      template: ctx.autoReply,
    });
  }
  return {
    kind: 'ticket',
    ticketId: id,
    reference,
    subject,
    unknownSender: requester.companyId === null,
    followUpOf: closedThread
      ? {
          id: closedThread.id,
          reference: closedThread.reference,
          followers: await followUpRecipients(client, closedThread.id),
        }
      : null,
  };
}
