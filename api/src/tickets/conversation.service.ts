import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  AttachmentListItem,
  AttachmentView,
  MessageView,
  TicketView,
  TimeEntryRequest,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import archiver from 'archiver';
import { PassThrough, type Readable } from 'node:stream';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { NotificationsService } from '../realtime/notifications.service';
import { withOrganisation } from '../db/tenant';
import { VIRUS_SCANNER, type VirusScanner } from '../scan/scanner';
import { FILE_STORAGE, type FileStorage, type StoredFile } from '../files/storage';
import { markDuplicates, previewKind, previewType } from './attachments';
import { recordChanges } from './history';
import { REFERENCE_SQL } from './references';
import { addWatcher, followerIds, ticketWorkers } from './watchers';
import { queueReplyEmail } from '../mail/outbox';
import { checkCopies } from '../mail/recipients';
import { checkTimes, TimeService } from './time.service';
import { TicketsService } from './tickets.service';

/** An uploaded file, as the upload handler hands it over. */
export interface Upload {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
  size: number;
}

export interface NewMessage {
  kind: 'reply' | 'note';
  body: string;
  /** A reply that resolves the ticket. */
  resolution: boolean;
  /** People @mentioned in an internal note (their IDs). */
  mentions?: readonly string[];
  /**
   * Public replies on service tickets only: people to add to or take off the ticket's copied
   * list.
   */
  ccAdd?: readonly string[];
  ccRemove?: readonly string[];
  /** Time spent, logged with the message so it has context (billing needs that). */
  time?: TimeEntryRequest;
}

export const MAX_FILES_PER_MESSAGE = 10;
const MAX_BODY = 50_000;

/** Types a browser may show inline; anything else is sent as a plain download. */
const SAFE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

/** A file name that is safe to store and send back: no folders, no control characters. */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  const short = cleaned.length > 200 ? cleaned.slice(cleaned.length - 200) : cleaned;
  return short && short !== '.' && short !== '..' ? short : 'file';
}

/**
 * A stored file's stream, with an error listener from the start: the stream is opened inside
 * the database transaction but only piped to the browser after it commits, and an error with
 * nobody listening would stop the whole server. The real handling is the response's pipeline.
 */
function openQuietly(stream: Readable): Readable {
  stream.on('error', () => undefined);
  return stream;
}

/** A name that isn't used yet in the ZIP: "report.pdf", then "report (2).pdf" and so on. */
export function uniqueName(fileName: string, used: Set<string>): string {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  let name = fileName;
  for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${stem} (${n})${ext}`;
  used.add(name.toLowerCase());
  return name;
}

/** The type to send a download as: its own if a browser can show it safely, otherwise generic. */
export function downloadType(contentType: string): string {
  const type = contentType.toLowerCase().split(';')[0]!.trim();
  return SAFE_TYPES.has(type) ? type : 'application/octet-stream';
}

interface MessageRow {
  id: string;
  kind: 'reply' | 'note';
  body: string;
  body_html: string | null;
  is_resolution: boolean;
  created_at: Date;
  user_id: string | null;
  user_name: string | null;
  requester_id: string | null;
  requester_name: string | null;
  requester_email: string | null;
  requester_known: boolean;
  attachments: AttachmentView[] | null;
  mentions: { id: string; displayName: string }[] | null;
  merged_from: string | null;
}

function toView(row: MessageRow): MessageView {
  return {
    id: row.id,
    kind: row.kind,
    author: row.user_id
      ? { type: 'agent', id: row.user_id, displayName: row.user_name ?? '' }
      : {
          type: 'requester',
          id: row.requester_id!,
          displayName: row.requester_name,
          email: row.requester_email ?? '',
          known: row.requester_known,
        },
    body: row.body,
    bodyHtml: row.body_html,
    isResolution: row.is_resolution,
    createdAt: row.created_at.toISOString(),
    attachments: (row.attachments ?? []).map((a) => ({
      ...a,
      preview: a.removed ? null : previewKind(a.fileName, a.contentType),
    })),
    mentions: row.mentions ?? [],
    mergedFrom: row.merged_from,
  };
}

const SELECT = `
  SELECT m.id, m.kind, m.body, m.body_html, m.is_resolution, m.created_at,
         u.id AS user_id, u.display_name AS user_name,
         r.id AS requester_id,
         (r.company_id IS NOT NULL AND m.sender_verified IS TRUE) AS requester_known,
         -- A cancelled ticket keeps no customer details, and viewing it is open to everyone.
         CASE WHEN w.status = 'cancelled' AND r.id IS NOT NULL THEN 'Customer (removed)'
              ELSE r.display_name END AS requester_name,
         CASE WHEN w.status = 'cancelled' THEN NULL ELSE r.email END AS requester_email,
         (SELECT json_agg(json_build_object('id', a.id, 'fileName', a.file_name,
                   'contentType', a.content_type, 'sizeBytes', a.size_bytes,
                   'scanning', a.scan_status = 'pending',
                   'removed', a.scan_status = 'removed') ORDER BY a.created_at, a.file_name)
          FROM attachments a
          WHERE a.message_id = m.id
            AND NOT (w.status = 'cancelled' AND m.author_requester_id IS NOT NULL)) AS attachments,
         (SELECT json_agg(json_build_object('id', mu.id, 'displayName', mu.display_name)
                          ORDER BY mu.display_name)
          FROM message_mentions mm JOIN users mu ON mu.id = mm.user_id
          WHERE mm.message_id = m.id) AS mentions,
         (SELECT ${REFERENCE_SQL} FROM work_item_references r
          WHERE r.work_item_id = m.merged_from_id AND r.is_current) AS merged_from
  FROM messages m
  JOIN work_items w ON w.id = m.work_item_id
  LEFT JOIN users u ON u.id = m.author_user_id
  LEFT JOIN requesters r ON r.id = m.author_requester_id`;

/**
 * A ticket's conversation. Anyone who can see a ticket can read and add to it. Public
 * replies are also queued to be emailed to the customer when email is set up (api/src/mail);
 * internal notes never are.
 */
@Injectable()
export class ConversationService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(VIRUS_SCANNER) private readonly scanner: VirusScanner,
    private readonly tickets: TicketsService,
    private readonly notifications: NotificationsService,
    private readonly time: TimeService,
  ) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  /** Oldest first, as the conversation happened. */
  list(s: ActiveSession, access: Access, ticket: string): Promise<MessageView[]> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const { rows } = await client.query<MessageRow>(
        `${SELECT} WHERE m.work_item_id = $1 ORDER BY m.created_at, m.id`,
        [id],
      );
      return rows.map(toView);
    });
  }

  /** Adds and removes copied people, recording who was added and removed. */
  private async changeCopied(
    client: PoolClient,
    s: ActiveSession,
    workItemId: string,
    add: readonly string[],
    remove: readonly string[],
  ): Promise<void> {
    const { rows } = await client.query<{ email: string }>(
      'SELECT email::text AS email FROM ticket_cc WHERE work_item_id = $1',
      [workItemId],
    );
    const have = rows.map((r) => r.email.toLowerCase());
    const removed = remove.filter((e) => have.includes(e));
    const added = add.filter((e) => !have.includes(e));
    if (removed.length) {
      await client.query(
        'DELETE FROM ticket_cc WHERE work_item_id = $1 AND lower(email::text) = ANY($2)',
        [workItemId, removed],
      );
    }
    for (const email of added) {
      await client.query(
        `INSERT INTO ticket_cc (organisation_id, work_item_id, email) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [s.organisationId, workItemId, email],
      );
    }
    if (removed.length || added.length) {
      await recordChanges(client, s.organisationId, workItemId, s.userId, [
        // Only how many: the history can't be erased, so it holds no addresses.
        { change: 'cc', from: removed.length, to: added.length },
      ]);
    }
  }

  async add(
    s: ActiveSession,
    access: Access,
    ticket: string,
    input: NewMessage,
    files: readonly Upload[],
  ): Promise<MessageView> {
    const body = input.body.trim();
    if (!body && !files.length) throw new BadRequestException('Write a message or attach a file.');
    if (body.length > MAX_BODY) throw new BadRequestException('That message is too long.');
    if (files.length > MAX_FILES_PER_MESSAGE) {
      throw new BadRequestException(`Attach at most ${MAX_FILES_PER_MESSAGE} files at a time.`);
    }
    if (input.resolution && input.kind !== 'reply') {
      throw new BadRequestException('Only a public reply can be the resolution.');
    }
    if ((input.ccAdd?.length || input.ccRemove?.length) && input.kind !== 'reply') {
      throw new BadRequestException('Only a public reply can copy people in.');
    }
    if (input.mentions?.length && input.kind !== 'note') {
      throw new BadRequestException('Only internal notes can mention people.');
    }
    if (input.time) {
      if (!body) throw new BadRequestException('Say what the time was spent on, in the message.');
      checkTimes(new Date(input.time.startedAt), new Date(input.time.endedAt));
    }
    // Check the ticket can be seen before writing anything to disk.
    await this.run(s, async (client) => {
      const id = await this.tickets.resolveForChange(client, s, access, ticket);
      if (input.kind === 'reply') {
        const { rows } = await client.query<{ kind: string }>(
          'SELECT kind FROM tickets WHERE work_item_id = $1',
          [id],
        );
        // Project tickets carry project notes only; nothing on them is ever mailed.
        if (rows[0]?.kind === 'project') {
          throw new BadRequestException('Project tickets only take project notes, not replies.');
        }
      }
    });
    // Files are written before the database rows. If saving the message then fails, the
    // files are left unreferenced on disk (harmless, and a clean-up job can remove them).
    // Every file is scanned first: a virus is refused outright, and if the scanner can't be
    // reached the file is kept locked until a retry passes it.
    const stored: { upload: Upload; file: StoredFile; scanStatus: 'clean' | 'pending' }[] = [];
    for (const upload of files) {
      const scan = await this.scanner.scan(upload.buffer);
      if (scan.status === 'infected') {
        for (const done of stored) await this.storage.remove(done.file.key).catch(() => undefined);
        throw new BadRequestException(
          `“${cleanFileName(upload.originalname)}” was blocked: the virus scanner found ${scan.signature}.`,
        );
      }
      stored.push({
        upload,
        file: await this.storage.put(s.organisationId, upload.buffer),
        scanStatus: scan.status === 'clean' ? 'clean' : 'pending',
      });
    }
    let told: {
      ticket: TicketView;
      mentioned: string[];
      followers: string[];
    } | null = null;
    const message = await this.run(s, async (client) => {
      const id = await this.tickets.resolveForChange(client, s, access, ticket);
      const before = await this.tickets.load(client, id, false);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO messages (organisation_id, work_item_id, kind, author_user_id, body, is_resolution)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [s.organisationId, id, input.kind, s.userId, body, input.resolution],
      );
      const messageId = rows[0]!.id;
      // The time is checked and saved with the message: if it clashes, nothing is saved.
      if (input.time) await this.time.addWithMessage(client, s, id, messageId, input.time);
      for (const { upload, file, scanStatus } of stored) {
        await client.query(
          `INSERT INTO attachments (organisation_id, message_id, file_name, content_type,
                                    size_bytes, sha256, storage_key, scan_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            s.organisationId,
            messageId,
            cleanFileName(upload.originalname),
            upload.mimetype || 'application/octet-stream',
            file.sizeBytes,
            file.sha256,
            file.key,
            scanStatus,
          ],
        );
      }
      // A resolution reply resolves the ticket; any other public reply sets Awaiting reply and a
      // first note on a new ticket puts it in progress.
      if (input.resolution) {
        await client.query(
          `UPDATE work_items SET status = 'resolved', closed_at = COALESCE(closed_at, now()),
                  updated_at = now() WHERE id = $1`,
          [id],
        );
      } else {
        // A public reply to the customer puts the ticket to Awaiting reply;
        // a first internal note only puts a new or reopened ticket in
        // progress. A ticket on hold, or already awaiting a reply, stays as it is.
        await client.query(
          `UPDATE work_items SET status = CASE
                    WHEN $2::text = 'reply' AND status IN ('new', 'open', 'reopened') THEN 'pending'::work_item_status
                    WHEN $2::text = 'note' AND status IN ('new', 'reopened') THEN 'open'::work_item_status
                    ELSE status END,
                  updated_at = now() WHERE id = $1`,
          [id, input.kind],
        );
      }
      // Cc changes become the ticket's copied list (so later replies keep them) and are in the
      // history.
      if (input.kind === 'reply') {
        const asked = input.ccAdd?.length || input.ccRemove?.length;
        if (asked) {
          const kind = await client.query<{ kind: string }>(
            'SELECT kind::text AS kind FROM tickets WHERE work_item_id = $1',
            [id],
          );
          if (kind.rows[0]?.kind !== 'service') {
            throw new BadRequestException(
              'Replies on project tickets are not emailed, so they have no Cc.',
            );
          }
        }
        const copies = await checkCopies(client, id, input);
        await this.changeCopied(client, s, id, copies.ccAdd, copies.ccRemove);
      }
      // A public reply also goes to the customer (and anyone copied in) by email, when email is
      // set up. It is queued here, in the same transaction, and sent by the mail sweep.
      if (input.kind === 'reply') {
        const author = await client.query<{ name: string }>(
          'SELECT display_name AS name FROM users WHERE id = $1',
          [s.userId],
        );
        await queueReplyEmail(client, {
          organisationId: s.organisationId,
          workItemId: id,
          messageId,
          authorName: author.rows[0]?.name ?? '',
          authorUserId: s.userId,
        });
      }
      // @mentions: only people who work tickets, and only if their name is really in the
      // note. Being mentioned makes someone a watcher of the ticket.
      const mentioned: string[] = [];
      if (input.kind === 'note' && input.mentions?.length) {
        for (const person of await ticketWorkers(client, [...new Set(input.mentions)], id)) {
          // Mentioning yourself does nothing (and doesn't make you a watcher).
          if (person.id === s.userId || !body.includes(`@${person.displayName}`)) continue;
          await client.query(
            `INSERT INTO message_mentions (organisation_id, message_id, user_id)
             VALUES ($1, $2, $3)`,
            [s.organisationId, messageId, person.id],
          );
          await addWatcher(client, s.organisationId, id, person.id, s.userId);
          mentioned.push(person.id);
        }
      }
      // A reply can change the status; that goes in the history too.
      await this.tickets.recordAndLoad(client, s, before);
      told = { ticket: before, mentioned, followers: await followerIds(client, id) };
      const message = await client.query<MessageRow>(`${SELECT} WHERE m.id = $1`, [messageId]);
      return toView(message.rows[0]!);
    });
    // Everyone who follows the ticket (its assignee and its watchers) hears about a reply,
    // a note or the resolution, except the author. Someone @mentioned gets the mention
    // instead, so nobody is told twice.
    const t = told as { ticket: TicketView; mentioned: string[]; followers: string[] } | null;
    if (t) {
      try {
        const who = await this.tickets.nameOf(s, s.realUserId);
        const ref = t.ticket.reference;
        const base = {
          organisationId: s.organisationId,
          ticketId: t.ticket.id,
          ticketReference: ref,
        };
        const mentions = t.mentioned
          .filter((userId) => userId !== s.userId)
          .map((userId) => ({
            ...base,
            userId,
            kind: 'mention' as const,
            title: `${who} mentioned you on ${ref}`,
            body: `In an internal note on “${t.ticket.subject}”.`,
          }));
        const others = t.followers
          .filter((userId) => userId !== s.userId && !t.mentioned.includes(userId))
          .map((userId) => ({
            ...base,
            userId,
            kind: input.resolution ? ('resolved' as const) : input.kind,
            title: input.resolution
              ? `Resolved: ${ref}`
              : `${input.kind === 'reply' ? 'New reply' : 'New note'} on ${ref}`,
            body: input.resolution
              ? `${who} resolved “${t.ticket.subject}”.`
              : `${who} on “${t.ticket.subject}”.`,
          }));
        await this.notifications.notify([...mentions, ...others]);
      } catch {
        // The message is saved; a problem telling people never fails it.
      }
    }
    return message;
  }

  /**
   * Hands a ticket back to its team with a note: the note
   * is kept as an internal note, the person comes off the ticket, and it stays in the team
   * for the team lead or coordinator to reassign, or for another agent to take. The person
   * working on it can escalate, and so can anyone who assigns tickets in its team.
   */
  async escalate(
    s: ActiveSession,
    access: Access,
    ticket: string,
    note: string,
  ): Promise<TicketView> {
    const text = note.trim();
    if (!text) throw new BadRequestException('Say why it is being escalated.');
    if (text.length > MAX_BODY) throw new BadRequestException('That note is too long.');
    let heardOf: { to: string[]; ticket: TicketView } | null = null;
    let escalatedFrom: TicketView | null = null;
    const escalated = await this.run(s, async (client) => {
      const id = await this.tickets.resolveForChange(client, s, access, ticket);
      const { rows } = await client.query<{ team: string | null; assignee: string | null }>(
        `SELECT team_node_id AS team, assignee_user_id AS assignee FROM work_items
         WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const { team, assignee } = rows[0]!;
      const assigner =
        team === null
          ? access.can('tickets.assign') || access.nodesWhere('tickets.assign').length > 0
          : access.can('tickets.assign', team);
      if (assignee !== s.userId && !assigner) {
        throw new ForbiddenException(
          'Only the person working on this ticket, or someone who assigns tickets in its team, can escalate it.',
        );
      }
      const before = await this.tickets.load(client, id, false);
      escalatedFrom = before;
      await client.query(
        `INSERT INTO messages (organisation_id, work_item_id, kind, author_user_id, body)
         VALUES ($1, $2, 'note', $3, $4)`,
        [s.organisationId, id, s.userId, `Escalated: ${text}`],
      );
      // Like any first note, it puts a new ticket in progress.
      await client.query(
        `UPDATE work_items SET assignee_user_id = NULL, scheduled_start = NULL, scheduled_end = NULL,
                schedule_on_site = false, schedule_remind_minutes = NULL, schedule_reminded_for = NULL,
                status = CASE WHEN status IN ('new', 'reopened') THEN 'open'::work_item_status ELSE status END,
                updated_at = now()
         WHERE id = $1`,
        [id],
      );
      await recordChanges(client, s.organisationId, id, s.userId, [
        { change: 'escalated', from: null, to: { note: text } },
      ]);
      // The team's lead, and the coordinators of the departments above it, are told.
      if (team) {
        const people = await client.query<{ user_id: string }>(
          `WITH RECURSIVE up AS (
             SELECT id, parent_id FROM tree_nodes WHERE id = $1
             UNION ALL
             SELECT n.id, n.parent_id FROM tree_nodes n JOIN up ON n.id = up.parent_id
           )
           SELECT DISTINCT g.user_id FROM role_grants g JOIN up ON g.node_id = up.id
           WHERE g.role IN ('team_lead', 'coordinator')`,
          [team],
        );
        heardOf = { to: people.rows.map((r) => r.user_id), ticket: before };
      }
      return this.tickets.recordAndLoad(client, s, before);
    });
    const told = heardOf as { to: string[]; ticket: TicketView } | null;
    await this.tickets.notifyFollowers(
      s,
      escalatedFrom as unknown as TicketView,
      escalated,
      told?.to ?? [],
    );
    if (told) {
      try {
        const who = await this.tickets.nameOf(s, s.realUserId);
        await this.notifications.notify(
          told.to
            .filter((userId) => userId !== s.userId)
            .map((userId) => ({
              organisationId: s.organisationId,
              userId,
              kind: 'escalated' as const,
              ticketId: told.ticket.id,
              ticketReference: told.ticket.reference,
              title: `Escalated: ${told.ticket.reference}`,
              body: `${who} handed back “${told.ticket.subject}”: ${text.slice(0, 200)}`,
            })),
        );
      } catch {
        // The escalation is saved; a problem telling people never fails it.
      }
    }
    return escalated;
  }

  /** An attachment's details and content, if it belongs to a ticket the person can see. */
  download(
    s: ActiveSession,
    access: Access,
    ticket: string,
    attachmentId: string,
    action: 'attachment.downloaded' | 'attachment.previewed' = 'attachment.downloaded',
  ): Promise<{
    fileName: string;
    contentType: string;
    rawType: string;
    sizeBytes: number;
    content: Readable;
  }> {
    if (!/^[0-9a-f-]{36}$/i.test(attachmentId)) throw new NotFoundException('No such file.');
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const { rows } = await client.query<{
        fileName: string;
        contentType: string;
        sizeBytes: number;
        storageKey: string;
        scanStatus: string;
      }>(
        `SELECT a.file_name AS "fileName", a.content_type AS "contentType",
                a.size_bytes AS "sizeBytes", a.storage_key AS "storageKey",
                a.scan_status AS "scanStatus"
         FROM attachments a JOIN messages m ON m.id = a.message_id
           JOIN work_items w ON w.id = m.work_item_id
         WHERE a.id = $1 AND m.work_item_id = $2
           AND NOT (w.status = 'cancelled' AND m.author_requester_id IS NOT NULL)`,
        [attachmentId, id],
      );
      const row = rows[0];
      if (!row) throw new NotFoundException('No such file.');
      if (row.scanStatus === 'removed') {
        throw new NotFoundException('This file was removed because a virus was found in it.');
      }
      if (row.scanStatus !== 'clean') {
        throw new ConflictException(
          'This file is waiting for the virus scan and can’t be downloaded yet. Try again in a few minutes.',
        );
      }
      if (action === 'attachment.previewed' && !previewKind(row.fileName, row.contentType)) {
        throw new BadRequestException('This kind of file can’t be previewed. Download it instead.');
      }
      await recordAudit(client, s.organisationId, {
        action,
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { fileName: row.fileName },
      });
      return {
        fileName: row.fileName,
        contentType: downloadType(row.contentType),
        rawType: row.contentType,
        sizeBytes: Number(row.sizeBytes),
        content: openQuietly(this.storage.open(row.storageKey)),
      };
    });
  }

  /**
   * Every file on a ticket, oldest first, with who sent it, the message it came with and whether
   * it repeats an earlier file. Customer files on a cancelled ticket are hidden, as in the
   * conversation.
   */
  listAttachments(s: ActiveSession, access: Access, ticket: string): Promise<AttachmentListItem[]> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const { rows } = await client.query<{
        id: string;
        fileName: string;
        contentType: string;
        sizeBytes: number;
        sha256: string;
        scanStatus: string;
        receivedAt: Date;
        messageId: string;
        fromType: 'agent' | 'requester';
        fromName: string | null;
      }>(
        `SELECT a.id, a.file_name AS "fileName", a.content_type AS "contentType",
                a.size_bytes AS "sizeBytes", a.sha256, a.scan_status AS "scanStatus",
                a.created_at AS "receivedAt", m.id AS "messageId",
                CASE WHEN m.author_user_id IS NOT NULL THEN 'agent' ELSE 'requester' END AS "fromType",
                COALESCE(u.display_name, r.display_name, r.email) AS "fromName"
         FROM attachments a JOIN messages m ON m.id = a.message_id
           JOIN work_items w ON w.id = m.work_item_id
           LEFT JOIN users u ON u.id = m.author_user_id
           LEFT JOIN requesters r ON r.id = m.author_requester_id
         WHERE m.work_item_id = $1
           AND NOT (w.status = 'cancelled' AND m.author_requester_id IS NOT NULL)
         ORDER BY a.created_at, a.file_name, a.id`,
        [id],
      );
      const marks = markDuplicates(
        rows
          .filter((r) => r.scanStatus !== 'removed')
          .map((r) => ({
            id: r.id,
            fileName: r.fileName,
            sha256: r.sha256,
            receivedAt: r.receivedAt.toISOString(),
          })),
      );
      return rows.map((r) => {
        const mark = marks.get(r.id);
        const removed = r.scanStatus === 'removed';
        return {
          id: r.id,
          fileName: r.fileName,
          contentType: r.contentType,
          sizeBytes: Number(r.sizeBytes),
          receivedAt: r.receivedAt.toISOString(),
          messageId: r.messageId,
          from: {
            type: r.fromType,
            displayName: r.fromType === 'requester' && r.fromName === null ? null : r.fromName,
          },
          scanning: r.scanStatus === 'pending',
          removed,
          preview: removed ? null : previewKind(r.fileName, r.contentType),
          duplicateOf: mark?.duplicateOf ?? null,
          copies: mark?.copies ?? 1,
          newerVersion: mark?.newerVersion ?? false,
          earlierVersion: mark?.earlierVersion ?? false,
        };
      });
    });
  }

  /**
   * A file to show inside the desk, only for the preview types (pictures, PDFs, .txt, .log and
   * .conf text). Same checks and audit as a download.
   */
  async preview(
    s: ActiveSession,
    access: Access,
    ticket: string,
    attachmentId: string,
  ): Promise<{
    kind: 'image' | 'pdf' | 'text';
    contentType: string;
    sizeBytes: number;
    content: Readable;
  }> {
    const file = await this.download(s, access, ticket, attachmentId, 'attachment.previewed');
    const kind = previewKind(file.fileName, file.rawType)!;
    return {
      kind,
      contentType: previewType(kind, file.rawType),
      sizeBytes: file.sizeBytes,
      content: file.content,
    };
  }

  /**
   * Every clean file on the ticket in one ZIP, skipping exact repeats so a file sent three times
   * is in it once. Files still being scanned or removed are left out.
   */
  async zip(
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<{ name: string; stream: Readable }> {
    const { reference, files } = await this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const { rows } = await client.query<{
        id: string;
        fileName: string;
        sha256: string;
        storageKey: string;
        receivedAt: Date;
      }>(
        `SELECT a.id, a.file_name AS "fileName", a.sha256, a.storage_key AS "storageKey",
                a.created_at AS "receivedAt"
         FROM attachments a JOIN messages m ON m.id = a.message_id
           JOIN work_items w ON w.id = m.work_item_id
         WHERE m.work_item_id = $1 AND a.scan_status = 'clean'
           AND NOT (w.status = 'cancelled' AND m.author_requester_id IS NOT NULL)
         ORDER BY a.created_at, a.file_name, a.id`,
        [id],
      );
      if (rows.length === 0) throw new NotFoundException('This ticket has no files to download.');
      await recordAudit(client, s.organisationId, {
        action: 'attachment.zipped',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { files: rows.length },
      });
      return { reference: ticket, files: rows };
    });
    // Skip exact repeats, then add the files one at a time, opening each only when it is its
    // turn, so a missing file fails the download instead of crashing the server.
    const seenContent = new Set<string>();
    const queue = files.filter((f) => {
      if (seenContent.has(f.sha256)) return false;
      seenContent.add(f.sha256);
      return true;
    });
    const usedNames = new Set<string>();
    const archive = archiver('zip', { zlib: { level: 6 } });
    const out = new PassThrough();
    let source: Readable | null = null;
    const fail = (e: Error) => {
      archive.abort();
      out.destroy(e);
    };
    const addNext = () => {
      const f = queue.shift();
      if (!f) {
        archive.finalize().catch(fail);
        return;
      }
      source = this.storage.open(f.storageKey);
      source.on('error', fail);
      archive.append(source, { name: uniqueName(f.fileName, usedNames) });
    };
    archive.on('error', fail);
    archive.on('entry', addNext);
    // The person cancelled or the connection dropped: stop reading files.
    out.on('close', () => {
      archive.abort();
      source?.destroy();
    });
    archive.pipe(out);
    addNext();
    return { name: `${reference}-attachments.zip`, stream: out };
  }
}
