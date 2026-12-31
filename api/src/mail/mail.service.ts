import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { restoreRunning } from '../backup/maintenance';
import type {
  CreateCustomerFromSenderRequest,
  GenericDomainsView,
  MailBlockView,
  MailCheckResult,
  MailSettingsView,
  TicketView,
  UpdateMailSettingsRequest,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { VIRUS_SCANNER, type VirusScanner } from '../scan/scanner';
import { FILE_STORAGE, type FileStorage, type StoredFile } from '../files/storage';
import { NotificationsService } from '../realtime/notifications.service';
import { markRequesterTicketsStale, syncTicketSla } from '../sla/sla';
import { cleanFileName, MAX_FILES_PER_MESSAGE } from '../tickets/conversation.service';

/** Inline pictures kept inside a customer email's HTML: each, and all together, in bytes. */
const MAX_INLINE_IMAGE = 150_000;
const MAX_INLINE_TOTAL = 250_000;
import { domainOf, normaliseDomain } from '../tickets/requesters';
import { TicketsService } from '../tickets/tickets.service';
import {
  MAIL_CONNECTORS,
  MailThrottledError,
  type InboundMail,
  type MailboxConnector,
  type MailConnectorFactory,
  type OutboundAttachment,
  type OutboundMail,
} from './connector';
import {
  mailKey,
  processInbound,
  recordIgnored,
  screenInbound,
  type InboundOutcome,
  type StoredAttachment,
} from './inbound';
import { loadMailSettings, mailIsOn, resolvedNoteFor, type MailSettingsRow } from './outbox';
import { escapeHtml, extractInlineImages, sanitiseSignature, signatureHtml } from './html';
import { FONT_SELECT, toFontView } from './fonts.service';
import {
  CLOSING_PLACEHOLDERS,
  htmlToText,
  isEmailAddress,
  MAX_HTML_IN,
  normaliseBlockPattern,
  TEMPLATE_PLACEHOLDERS,
} from './parse';
import { isGenericDomain, loadGenericDomains, PUBLIC_EMAIL_DOMAINS } from './public-domains';

/** How often the mailbox is read and waiting email is sent. */
const SWEEP_EVERY_MS = 30_000;

/** A reply has a file the virus scanner has not passed yet; it waits without counting a try. */
class ScanPendingError extends Error {
  constructor() {
    super('An attachment is waiting for the virus scan.');
    this.name = 'ScanPendingError';
  }
}
const FETCH_AT_A_TIME = 50;
/** The most parts of one email looked at for inline pictures. */
const MAX_INLINE_PARTS = 50;
/** An outgoing email is tried this many times, with a longer wait each time, then given up on. */
const MAX_SEND_ATTEMPTS = 8;
const MAX_BACKOFF_SECONDS = 30 * 60;
/** An email that cannot be turned into a ticket this many times is set aside and the admins told. */
const MAX_IMPORT_FAILURES = 5;
/** Admins hear that the mailbox is failing once it has been for this long, then once a day. */
const ALERT_AFTER_MINUTES = 10;
/** Microsoft's simple attachment upload takes files up to this size. */
const MAX_SENT_FILE_BYTES = 3 * 1024 * 1024;
const MAX_SENT_TOTAL_BYTES = 10 * 1024 * 1024;
/** A claimed outgoing email is left alone this long; if the app dies mid-send it is tried again after. */
const LEASE_MINUTES = 5;

const NOT_CONFIGURED =
  'Microsoft 365 is not set up yet, so the mailbox cannot be reached. Enter the app details in the Setup wizard (Admin, Setup) or see docs/entra-setup.md.';
const GOOGLE_NOT_CONFIGURED =
  'Google Workspace is not connected yet, so the mailbox cannot be reached. Enter the app details and click Connect in Admin, SSO Provider.';

function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 500);
}

/** Text for one line: control characters become spaces. */
function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

/**
 * An email with the characters the database refuses (or that have no business in a name or
 * subject) taken out, so one odd email can't fail every time it is tried.
 */
function withoutControlCharacters(mail: InboundMail): InboundMail {
  const address = (a: InboundMail['from']) => ({
    address: oneLine(a.address),
    name: a.name === null ? null : oneLine(a.name),
  });
  const body = (value: string | null) =>
    value === null ? null : value.split(String.fromCharCode(0)).join('');
  return {
    ...mail,
    subject: oneLine(mail.subject.slice(0, 2000)),
    from: address(mail.from),
    to: mail.to.map(address),
    cc: mail.cc.map(address),
    text: body(mail.text),
    html: body(mail.html),
  };
}

interface OutboxRow {
  id: string;
  work_item_id: string;
  message_id: string | null;
  kind: 'reply' | 'auto_reply' | 'closing';
  to_addresses: string[];
  cc_addresses: string[];
  subject: string;
  body: string;
  body_html: string | null;
  attempts: number;
}

/**
 * Reads the support mailbox and sends the emails waiting to go out. It runs in the API
 * process, like the SLA sweep and task reminders, because telling people (the bell, push)
 * happens here; several API processes are safe, because only one holds the lock at a time
 * and each outgoing email is claimed in the database.
 */
@Injectable()
export class MailService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Mail');
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private readonly limitTold = new Map<string, number>();

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(VIRUS_SCANNER) private readonly scanner: VirusScanner,
    @Inject(MAIL_CONNECTORS) private readonly connectors: MailConnectorFactory,
    private readonly notifications: NotificationsService,
    private readonly tickets: TicketsService,
    @Inject(RUNTIME_SETTINGS) private readonly runtime: RuntimeSettings,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  // ---- the sweep ---------------------------------------------------------------------------

  /** Reads and sends for every organisation that has mail switched on. */
  async sweep(): Promise<void> {
    if (this.running) return;
    // Mail read now would be marked as read and then thrown away with the rest.
    if (await restoreRunning(this.pool)) return;
    this.running = true;
    // One API process at a time: the lock lives on this connection until the sweep ends.
    const lock = await this.pool.connect();
    try {
      const got = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(472010) AS ok');
      if (!got.rows[0]!.ok) return;
      const { rows } = await lock.query<{ id: string }>('SELECT app_organisation_ids() AS id');
      for (const org of rows) {
        try {
          await this.sweepOrganisation(org.id);
        } catch (error) {
          this.log.warn(`Mail sweep failed for one organisation: ${describeError(error)}`);
        }
      }
    } catch (error) {
      this.log.warn(`Mail sweep failed: ${describeError(error)}`);
    } finally {
      // The lock belongs to this connection: drop it, or throw the connection away if we can't.
      const unlocked = await lock
        .query('SELECT pg_advisory_unlock(472010)')
        .then(() => true)
        .catch(() => false);
      lock.release(unlocked ? undefined : true);
      this.running = false;
    }
  }

  /** One organisation's turn: read new email, then send what is waiting. Exposed for tests. */
  async sweepOrganisation(organisationId: string): Promise<{ imported: number; sent: number }> {
    const settings = await withOrganisation(this.pool, organisationId, loadMailSettings);
    if (!mailIsOn(settings)) return { imported: 0, sent: 0 };
    const connector = await this.connectors.forMailbox(settings.mailboxAddress);
    if (!connector) {
      // Email is on but the chosen provider is not ready (not connected, disconnected, or the
      // other provider chosen before it was set up): say so instead of waiting silently.
      await this.recordFailure(organisationId, new Error(await this.notConfigured()));
      return { imported: 0, sent: 0 };
    }
    let imported = 0;
    let sent = 0;
    try {
      imported = await this.poll(organisationId, connector, settings);
      sent = await this.sendDue(organisationId, connector);
      await this.recordSuccess(organisationId);
    } catch (error) {
      await this.recordFailure(organisationId, error);
    }
    return { imported, sent };
  }

  // ---- reading -----------------------------------------------------------------------------

  private async poll(
    organisationId: string,
    connector: MailboxConnector,
    settings: MailSettingsRow & { mailboxAddress: string },
  ): Promise<number> {
    // Only mail received since email was switched on is read. The mark moves forward as mail is
    // dealt with, and stops at the first email that could not be, so nothing is skipped.
    const since = settings.readFrom ?? new Date();
    const mails = await connector.fetchNew(FETCH_AT_A_TIME, since, (ids) =>
      this.alreadySeen(organisationId, ids),
    );
    let imported = 0;
    let safeUpTo: Date | null = null;
    let blocked = false;
    for (const mail of mails) {
      const key = mailKey(mail);
      // Counted before the email is touched, so one that hangs or crashes the server is still
      // counted and, after a few starts, set aside instead of being read for ever.
      const attempt = await this.countAttempt(organisationId, key);
      if (attempt > MAX_IMPORT_FAILURES) {
        await this.setAside(organisationId, connector, mail);
        if (!blocked) safeUpTo = mail.receivedAt;
        continue;
      }
      try {
        const outcome = await this.import(organisationId, settings, mail);
        await connector.markProcessed(mail.providerId).catch(() => undefined);
        await this.clearAttempts(organisationId, key);
        if (outcome.kind === 'ticket' || outcome.kind === 'reply') imported += 1;
        if (!blocked) safeUpTo = mail.receivedAt;
        await this.tell(organisationId, outcome);
      } catch (error) {
        if (error instanceof MailThrottledError) {
          // The mailbox asked us to wait: not the email's fault.
          await this.clearAttempts(organisationId, key);
          throw error;
        }
        this.log.warn(`Could not import an email (try ${attempt}): ${describeError(error)}`);
        if (attempt >= MAX_IMPORT_FAILURES) {
          await this.setAside(organisationId, connector, mail);
          if (!blocked) safeUpTo = mail.receivedAt;
        } else {
          blocked = true;
        }
      }
    }
    if (safeUpTo) {
      // Exactly where it got to: mail with the same timestamp is offered again and recognised
      // as already seen. (An overlap would keep a busy minute's mail filling the page.)
      const mark = safeUpTo;
      await withOrganisation(this.pool, organisationId, (client) =>
        client.query(
          'UPDATE mail_settings SET read_from = GREATEST(COALESCE(read_from, $1), $1) WHERE organisation_id = $2',
          [mark, organisationId],
        ),
      );
    }
    return imported;
  }

  private alreadySeen(organisationId: string, providerIds: string[]): Promise<Set<string>> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT provider_id AS id FROM mail_messages
         WHERE direction = 'in' AND provider_id = ANY($1::text[])`,
        [providerIds],
      );
      return new Set(rows.map((r) => r.id));
    });
  }

  private countAttempt(organisationId: string, key: string): Promise<number> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ attempts: number }>(
        `INSERT INTO mail_import_attempts (organisation_id, internet_message_id, attempts)
         VALUES ($1, $2, 1)
         ON CONFLICT (organisation_id, internet_message_id)
         DO UPDATE SET attempts = mail_import_attempts.attempts + 1, updated_at = now()
         RETURNING attempts`,
        [organisationId, key],
      );
      return rows[0]!.attempts;
    });
  }

  private async clearAttempts(organisationId: string, key: string): Promise<void> {
    await withOrganisation(this.pool, organisationId, (client) =>
      client.query('DELETE FROM mail_import_attempts WHERE internet_message_id = $1', [key]),
    );
  }

  /** Takes an email that can't be imported out of the way, and makes sure a person looks at it. */
  private async setAside(
    organisationId: string,
    connector: MailboxConnector,
    mail: InboundMail,
  ): Promise<void> {
    await connector.markProcessed(mail.providerId).catch(() => undefined);
    // Recorded, so it is not read again.
    await withOrganisation(this.pool, organisationId, (client) =>
      recordIgnored(
        client,
        organisationId,
        // Only what is recorded: reading the rest of this email may be what failed.
        {
          internetMessageId: mail.internetMessageId,
          providerId: mail.providerId,
          from: { address: oneLine(mail.from.address), name: null },
        },
        'failed',
      ),
    );
    await this.clearAttempts(organisationId, mailKey(mail));
    await this.tellAdmins(
      organisationId,
      'Could not turn an email into a ticket',
      `An email from ${oneLine(mail.from.address.slice(0, 100))} (“${oneLine(mail.subject.slice(0, 80))}”) failed ${MAX_IMPORT_FAILURES} times and was left in the mailbox, marked as read. Please look at it there.`,
    );
  }

  /** Screens the email, saves its files, then the email itself (one transaction). */
  private async import(
    organisationId: string,
    settings: MailSettingsRow & { mailboxAddress: string },
    received: InboundMail,
  ): Promise<InboundOutcome> {
    const mail = withoutControlCharacters(received);
    // Mail that is going to be set aside never gets its files saved.
    const screened = await withOrganisation(this.pool, organisationId, (client) =>
      screenInbound(client, { organisationId, mailboxAddress: settings.mailboxAddress }, mail),
    );
    if (screened) return screened;
    const { stored, skipped, infected } = await this.storeAttachments(organisationId, mail);
    const inlineImages = await this.inlineImages(mail);
    let outcome: InboundOutcome | null = null;
    try {
      outcome = await withOrganisation(this.pool, organisationId, (client) =>
        processInbound(
          client,
          {
            organisationId,
            mailboxAddress: settings.mailboxAddress,
            defaultTypeId: settings.defaultTypeId,
            autoReply: {
              enabled: settings.autoReplyEnabled,
              subject: settings.autoReplySubject ?? '',
              body: settings.autoReplyBody ?? '',
            },
            attachments: stored,
            skipped,
            inlineImages,
          },
          mail,
        ),
      );
      // After the email is saved, so the notice can open the ticket it was found on.
      const ticket =
        outcome.kind === 'ticket' || outcome.kind === 'reply'
          ? { id: outcome.ticketId, reference: outcome.reference }
          : undefined;
      for (const f of infected) {
        await this.tellAdmins(
          organisationId,
          ticket ? `A virus was blocked on #${ticket.reference}` : 'A virus was blocked',
          `“${f.name.slice(0, 100)}” in an email from ${mail.from.address.slice(0, 100)} was removed: ${f.signature.slice(0, 100)}. The original email is still in the support mailbox.`,
          ticket,
        );
      }
      return outcome;
    } finally {
      // Files nobody refers to (the email failed or was set aside) are not kept.
      if (!outcome || (outcome.kind !== 'ticket' && outcome.kind !== 'reply')) {
        for (const f of stored) await this.storage.remove(f.storageKey).catch(() => undefined);
      }
    }
  }

  /** Small inline PNG, JPEG and GIF pictures, as data: addresses, for the email's HTML. */
  private async inlineImages(mail: InboundMail): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    // HTML this large isn't kept (see storedHtml), so it needs no pictures.
    if (!mail.html || mail.html.length > MAX_HTML_IN) return out;
    const html = mail.html.toLowerCase();
    let total = 0;
    for (const a of mail.attachments.slice(0, MAX_INLINE_PARTS)) {
      if (!a.inline || !a.contentId) continue;
      // Only pictures the HTML actually refers to are fetched.
      if (!html.includes(`cid:${a.contentId.toLowerCase()}`)) continue;
      const type = a.contentType.toLowerCase();
      if (!/^image\/(png|jpeg|jpg|gif)$/.test(type)) continue;
      if (a.size > MAX_INLINE_IMAGE || total + a.size > MAX_INLINE_TOTAL) continue;
      try {
        const content = await a.load();
        if (content.length > MAX_INLINE_IMAGE) continue;
        total += content.length;
        out[a.contentId] =
          `data:${type === 'image/jpg' ? 'image/jpeg' : type};base64,${content.toString('base64')}`;
      } catch {
        // A picture that can't be fetched is simply left out.
      }
    }
    return out;
  }

  private async storeAttachments(
    organisationId: string,
    mail: InboundMail,
  ): Promise<{
    stored: StoredAttachment[];
    skipped: string[];
    infected: { name: string; signature: string }[];
  }> {
    const stored: StoredAttachment[] = [];
    const skipped: string[] = [];
    const infected: { name: string; signature: string }[] = [];
    for (const a of mail.attachments) {
      if (a.inline) continue;
      const name = cleanFileName(a.name);
      if (stored.length >= MAX_FILES_PER_MESSAGE) {
        skipped.push(`${name} (too many files)`);
      } else if (a.size > this.config.files.maxBytes) {
        const mb = Math.round(this.config.files.maxBytes / 1024 / 1024);
        skipped.push(`${name} (over the ${mb} MB limit)`);
      } else {
        const content = await a.load();
        if (content.length > this.config.files.maxBytes) {
          skipped.push(`${name} (over the size limit)`);
          continue;
        }
        // Scanned before it is kept. A virus is dropped with a line in the message; if the
        // scanner can't be reached the file is kept but locked until a retry passes it.
        const scan = await this.scanner.scan(content);
        if (scan.status === 'infected') {
          skipped.push(`${name} (removed: a virus was found)`);
          infected.push({ name, signature: scan.signature });
          continue;
        }
        const file: StoredFile = await this.storage.put(organisationId, content);
        stored.push({
          scanStatus: scan.status === 'clean' ? 'clean' : 'pending',
          name,
          contentType: a.contentType || 'application/octet-stream',
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
          storageKey: file.key,
        });
      }
    }
    return { stored, skipped, infected };
  }

  /** Bell notifications for what an email did, after it is saved. */
  private async tell(organisationId: string, outcome: InboundOutcome): Promise<void> {
    try {
      if (outcome.kind === 'limited') {
        // One notice an hour: a flood must not fill the bell as well.
        if (Date.now() - (this.limitTold.get(organisationId) ?? 0) < 3_600_000) return;
        this.limitTold.set(organisationId, Date.now());
        await this.tellAdmins(
          organisationId,
          'Too much new email: some was not turned into tickets',
          `The hourly limit on new tickets from email was reached (last from ${oneLine(outcome.from.slice(0, 100))}). Email over the limit is left in the support mailbox, marked as read. Please look there.`,
        );
      } else if (outcome.kind === 'reply') {
        await this.notifications.notify(
          outcome.followers.map((userId) => ({
            organisationId,
            userId,
            kind: 'reply' as const,
            ticketId: outcome.ticketId,
            ticketReference: outcome.reference,
            title: `New reply on ${outcome.reference}`,
            body: `${outcome.senderName} on “${outcome.subject}”.`,
          })),
        );
      } else if (outcome.kind === 'ticket' && outcome.followUpOf) {
        const old = outcome.followUpOf;
        await this.notifications.notify(
          old.followers.map((userId) => ({
            organisationId,
            userId,
            kind: 'reply' as const,
            ticketId: outcome.ticketId,
            ticketReference: outcome.reference,
            title: `Customer wrote again after ${old.reference} was closed`,
            body: `A new ticket, ${outcome.reference}, follows it up: “${outcome.subject}”.`,
          })),
        );
      }
    } catch (error) {
      this.log.warn(`Could not tell people about an email: ${describeError(error)}`);
    }
  }

  // ---- sending -----------------------------------------------------------------------------

  /**
   * Sends the waiting emails that are due. Returns how many went out. Each one is claimed in a
   * short transaction (counting the try and leasing it for a few minutes), sent with no
   * transaction open, and its result saved in another, so a slow or failing send never holds
   * database locks and a failure while saving can't make the whole batch go out twice.
   */
  private async sendDue(organisationId: string, connector: MailboxConnector): Promise<number> {
    const claimed = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<OutboxRow>(
        `UPDATE mail_outbox o SET attempts = o.attempts + 1,
                next_attempt_at = now() + make_interval(mins => $1)
         WHERE o.id IN (SELECT id FROM mail_outbox
                        WHERE sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
                        ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED)
         RETURNING o.id, o.work_item_id, o.message_id, o.kind, o.to_addresses, o.cc_addresses,
                   o.subject, o.body, o.body_html, o.attempts`,
        [LEASE_MINUTES],
      );
      return rows.sort((x, y) => x.id.localeCompare(y.id));
    });
    let sent = 0;
    for (const row of claimed) {
      let result: { internetMessageId: string } | null = null;
      try {
        const mail = await withOrganisation(this.pool, organisationId, (client) =>
          this.prepare(client, row),
        );
        result = await connector.send(mail);
      } catch (error) {
        if (error instanceof ScanPendingError) {
          // Waiting for the virus scan is not a failed try: put it back without counting it
          // (for up to a day), and carry on with the next email.
          await withOrganisation(this.pool, organisationId, (client) =>
            client.query(
              `UPDATE mail_outbox SET last_error = $2, next_attempt_at = now() + interval '2 minutes',
                      attempts = CASE WHEN created_at < now() - interval '1 day'
                                      THEN attempts ELSE attempts - 1 END
               WHERE id = $1`,
              [row.id, error.message],
            ),
          );
          continue;
        }
        if (error instanceof MailThrottledError) {
          // The mailbox asked us to wait: that is not a failed try (a sending lock can last
          // hours), so put this email and the ones still waiting in this batch back uncounted.
          const rest = claimed.slice(claimed.indexOf(row) + 1).map((r) => r.id);
          await withOrganisation(this.pool, organisationId, (client) =>
            client.query(
              `UPDATE mail_outbox SET last_error = CASE WHEN id = $1 THEN $2 ELSE last_error END,
                      next_attempt_at = now() + make_interval(secs => $3),
                      attempts = CASE WHEN created_at < now() - interval '1 day'
                                      THEN attempts ELSE attempts - 1 END
               WHERE id = ANY($4::uuid[])`,
              [row.id, describeError(error), error.retryAfterSeconds, [row.id, ...rest]],
            ),
          );
          break; // let the mailbox recover
        }
        const wait = Math.min(30 * 2 ** (row.attempts - 1), MAX_BACKOFF_SECONDS);
        const final = row.attempts >= MAX_SEND_ATTEMPTS;
        await withOrganisation(this.pool, organisationId, (client) =>
          client.query(
            `UPDATE mail_outbox SET last_error = $2,
                    next_attempt_at = now() + make_interval(secs => $3),
                    failed_at = COALESCE(failed_at, CASE WHEN $4 THEN now() END)
             WHERE id = $1`,
            [row.id, describeError(error), wait, final],
          ),
        );
        if (final) {
          await this.tellSendFailed(organisationId, {
            id: row.id,
            workItemId: row.work_item_id,
            messageId: row.message_id,
            error: describeError(error),
          });
        }
        this.log.warn(describeError(error));
        continue;
      }
      sent += 1;
      try {
        await withOrganisation(this.pool, organisationId, (client) =>
          this.markSent(client, organisationId, row, result!.internetMessageId),
        );
      } catch (error) {
        // It went out; if this can't be saved it would be sent again after the lease, so
        // say loudly what happened.
        this.log.error(`An email was sent but could not be recorded: ${describeError(error)}`);
      }
    }
    return sent;
  }

  /** Works out what to send for one waiting email: its thread, and the files of the reply. */
  private async prepare(client: PoolClient, row: OutboxRow): Promise<OutboundMail> {
    const thread = await client.query<{ internet_message_id: string; provider_id: string | null }>(
      `SELECT internet_message_id, provider_id FROM mail_messages
       WHERE work_item_id = $1 AND kind = 'message'
       ORDER BY (direction = 'in') DESC, created_at DESC LIMIT 1`,
      [row.work_item_id],
    );
    const last = thread.rows[0];
    let text = row.body;
    let html: string | undefined;
    const attachments: OutboundAttachment[] = [];
    if (row.body_html) {
      const inline = extractInlineImages(row.body_html);
      html = inline.html;
      for (const image of inline.images) {
        attachments.push({
          name: `${image.contentId.split('@')[0]}.${image.contentType.split('/')[1]}`,
          contentType: image.contentType,
          content: image.content,
          contentId: image.contentId,
        });
      }
    }
    if (row.message_id) {
      const files = await client.query<{
        file_name: string;
        content_type: string;
        size_bytes: string;
        storage_key: string;
        scan_status: string;
      }>(
        `SELECT file_name, content_type, size_bytes, storage_key, scan_status FROM attachments
         WHERE message_id = $1 AND scan_status <> 'removed' ORDER BY created_at, file_name`,
        [row.message_id],
      );
      // A file the virus scanner has not passed yet holds the email back; the retry sends it.
      if (files.rows.some((f) => f.scan_status !== 'clean')) {
        throw new ScanPendingError();
      }
      let total = 0;
      const left: string[] = [];
      for (const f of files.rows) {
        const size = Number(f.size_bytes);
        if (size > MAX_SENT_FILE_BYTES || total + size > MAX_SENT_TOTAL_BYTES) {
          left.push(f.file_name);
          continue;
        }
        total += size;
        attachments.push({
          name: f.file_name,
          contentType: f.content_type,
          content: await readAll(this.storage.open(f.storage_key)),
        });
      }
      if (left.length) {
        const note = `(Not attached because it is too large to email: ${left.join(', ')}. Ask us and we will send it another way.)`;
        text += `\n\n${note}`;
        if (html) html += `<p>${escapeHtml(note)}</p>`;
      }
    }
    return {
      automatic:
        row.kind === 'auto_reply'
          ? 'auto-replied'
          : row.kind === 'closing'
            ? 'auto-generated'
            : undefined,
      to: row.to_addresses,
      cc: row.cc_addresses,
      subject: row.subject,
      text,
      html,
      replyTo: last
        ? { providerId: last.provider_id, internetMessageId: `<${last.internet_message_id}>` }
        : undefined,
      attachments,
    };
  }

  private async markSent(
    client: PoolClient,
    organisationId: string,
    row: OutboxRow,
    internetMessageId: string,
  ): Promise<void> {
    await client.query('UPDATE mail_outbox SET sent_at = now(), last_error = NULL WHERE id = $1', [
      row.id,
    ]);
    await client.query(
      `INSERT INTO mail_messages (organisation_id, internet_message_id, direction, kind,
                                  work_item_id, message_id)
       VALUES ($1, $2, 'out', $3, $4, $5) ON CONFLICT DO NOTHING`,
      [
        organisationId,
        internetMessageId.replace(/^<|>$/g, '').trim().toLowerCase(),
        row.kind === 'auto_reply' ? 'auto_reply' : row.kind === 'closing' ? 'closing' : 'message',
        row.work_item_id,
        row.message_id,
      ],
    );
    // The automatic answer counts as the first response, so the SLA is worked out again.
    if (row.kind === 'auto_reply') await syncTicketSla(client, organisationId, row.work_item_id);
  }

  private async tellSendFailed(
    organisationId: string,
    failed: { id: string; workItemId: string; messageId: string | null; error: string },
  ): Promise<void> {
    try {
      const info = await withOrganisation(this.pool, organisationId, async (client) => {
        const { rows } = await client.query<{ reference: string; author: string | null }>(
          `SELECT (SELECT CASE WHEN r.number < 1000000000 THEN r.prefix || '-' || r.number
                    ELSE lpad((r.number / 10000)::text, 6, '0') || '-' || lpad((r.number % 10000)::text, 4, '0') END
                   FROM work_item_references r WHERE r.work_item_id = $1 AND r.is_current) AS reference,
                  (SELECT author_user_id::text FROM messages WHERE id = $2) AS author`,
          [failed.workItemId, failed.messageId],
        );
        return rows[0];
      });
      const title = `An email could not be sent for ${info?.reference ?? 'a ticket'}`;
      const body = `The customer did not get it after ${MAX_SEND_ATTEMPTS} tries: ${failed.error.slice(0, 200)}`;
      const admins = await this.adminIds(organisationId);
      const people = new Set([...admins, ...(info?.author ? [info.author] : [])]);
      await this.notifications.notify(
        [...people].map((userId) => ({
          organisationId,
          userId,
          kind: 'mail' as const,
          ticketId: failed.workItemId,
          ticketReference: info?.reference,
          title,
          body,
        })),
      );
    } catch (error) {
      this.log.warn(`Could not report a failed email: ${describeError(error)}`);
    }
  }

  // ---- health ------------------------------------------------------------------------------

  private async recordSuccess(organisationId: string): Promise<void> {
    await withOrganisation(this.pool, organisationId, (client) =>
      client.query(
        `UPDATE mail_settings SET last_checked_at = now(), failing_since = NULL, last_error = NULL,
                alerted_at = NULL WHERE organisation_id = $1`,
        [organisationId],
      ),
    );
  }

  private async recordFailure(organisationId: string, error: unknown): Promise<void> {
    this.log.warn(`Mailbox problem: ${describeError(error)}`);
    const shouldAlert = await withOrganisation(this.pool, organisationId, async (client) => {
      const state = await client.query<{ long: boolean }>(
        `UPDATE mail_settings SET failing_since = COALESCE(failing_since, now()), last_error = $2
         WHERE organisation_id = $1
         RETURNING COALESCE(failing_since, now()) < now() - make_interval(mins => $3) AS long`,
        [organisationId, describeError(error), ALERT_AFTER_MINUTES],
      );
      if (!state.rows[0]?.long) return false;
      // Claim the alert, so it goes out once a day however many sweeps fail.
      const claimed = await client.query(
        `UPDATE mail_settings SET alerted_at = now()
         WHERE organisation_id = $1 AND (alerted_at IS NULL OR alerted_at < now() - interval '1 day')`,
        [organisationId],
      );
      return (claimed.rowCount ?? 0) > 0;
    });
    if (shouldAlert) {
      await this.tellAdmins(
        organisationId,
        'Email is not working',
        `The support mailbox has been failing for over ${ALERT_AFTER_MINUTES} minutes, so new email is not arriving and replies are not going out: ${describeError(error).slice(0, 200)}`,
      );
    }
  }

  private async adminIds(organisationId: string): Promise<string[]> {
    return withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT DISTINCT u.id FROM users u JOIN role_grants g ON g.user_id = u.id
         WHERE g.role = 'global_admin' AND u.status = 'active'`,
      );
      return rows.map((r) => r.id);
    });
  }

  private async tellAdmins(
    organisationId: string,
    title: string,
    body: string,
    ticket?: { id: string; reference: string },
  ): Promise<void> {
    try {
      const admins = await this.adminIds(organisationId);
      await this.notifications.notify(
        admins.map((userId) => ({
          organisationId,
          userId,
          kind: 'mail' as const,
          title,
          body,
          ...(ticket
            ? { ticketId: ticket.id, ticketReference: ticket.reference }
            : { url: '/settings/admin?tab=mail' }),
        })),
      );
    } catch (error) {
      this.log.warn(`Could not tell the admins: ${describeError(error)}`);
    }
  }

  // ---- settings (Admin, Mail) --------------------------------------------------------------

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  getSettings(s: ActiveSession): Promise<MailSettingsView> {
    return this.run(s, (client) => this.readSettings(client));
  }

  private async readSettings(client: PoolClient): Promise<MailSettingsView> {
    const { rows } = await client.query<{
      last_checked_at: Date | null;
      failing_since: Date | null;
      last_error: string | null;
    }>('SELECT last_checked_at, failing_since, last_error FROM mail_settings');
    const row = await loadMailSettings(client);
    const blocks = await client.query<{
      id: string;
      pattern: string;
      reason: string | null;
      created_at: Date;
    }>('SELECT id, pattern::text AS pattern, reason, created_at FROM mail_blocks ORDER BY pattern');
    const fonts = await client.query(`${FONT_SELECT} ORDER BY f.name`);
    const status = rows[0];
    return {
      serverConfigured: await this.providerReady(),
      provider: await this.runtime.mailProvider(),
      enabled: row?.enabled ?? false,
      mailboxAddress: row?.mailboxAddress ?? null,
      defaultTypeId: row?.defaultTypeId ?? null,
      signature: signatureHtml(row?.signature ?? null) || null,
      replyFontId: row?.replyFontId ?? null,
      fonts: fonts.rows.map(toFontView),
      autoReply: {
        enabled: row?.autoReplyEnabled ?? false,
        subject: row?.autoReplySubject ?? '',
        body: signatureHtml(row?.autoReplyBody ?? null),
      },
      closingNotes: {
        resolved: row?.resolvedNoteBody ?? '',
        feedbackUrl: row?.feedbackUrl ?? '',
        noResponse: {
          enabled: row?.noResponseEnabled ?? false,
          subject: row?.noResponseSubject ?? '',
          body: signatureHtml(row?.noResponseBody ?? null),
        },
      },
      closingPlaceholders: [...CLOSING_PLACEHOLDERS],
      status: {
        lastCheckedAt: status?.last_checked_at?.toISOString() ?? null,
        failingSince: status?.failing_since?.toISOString() ?? null,
        lastError: status?.last_error ?? null,
      },
      blocks: blocks.rows.map((b): MailBlockView => ({
        id: b.id,
        pattern: b.pattern,
        reason: b.reason,
        createdAt: b.created_at.toISOString(),
      })),
      placeholders: [...TEMPLATE_PLACEHOLDERS],
    };
  }

  async updateSettings(
    s: ActiveSession,
    input: UpdateMailSettingsRequest,
  ): Promise<MailSettingsView> {
    const address = input.mailboxAddress?.trim().toLowerCase() || null;
    if (address && !isEmailAddress(address)) {
      throw new BadRequestException('Enter the support mailbox’s full email address.');
    }
    if (input.enabled && !address) {
      throw new BadRequestException(
        'Enter the support mailbox’s address before switching email on.',
      );
    }
    if (input.enabled && !(await this.providerReady())) {
      throw new BadRequestException(await this.notConfigured());
    }
    const subject = input.autoReply.subject.trim();
    let body = input.autoReply.body.trim();
    // The message is HTML too (the support signature can be pasted into it).
    try {
      body = body ? sanitiseSignature(body) : '';
    } catch (error) {
      if (error instanceof RangeError) throw new BadRequestException(error.message);
      throw error;
    }
    const hasBody = htmlToText(body).trim() !== '' || /<img\b/i.test(body);
    if (input.autoReply.enabled && (!subject || !hasBody)) {
      throw new BadRequestException(
        'Write the auto-reply’s subject and message, or switch it off.',
      );
    }
    if (subject.length > 200) {
      throw new BadRequestException('That text is too long.');
    }
    // The signature is HTML: only formatting, links, tables and pictures are kept.
    let signature: string | null = null;
    try {
      signature = input.signature?.trim() ? sanitiseSignature(input.signature) || null : null;
    } catch (error) {
      if (error instanceof RangeError) throw new BadRequestException(error.message);
      throw error;
    }
    const notes = input.closingNotes;
    let noResponseBody = '';
    let feedbackUrl: string | null = null;
    if (notes) {
      try {
        noResponseBody = notes.noResponse.body.trim()
          ? sanitiseSignature(notes.noResponse.body)
          : '';
      } catch (error) {
        if (error instanceof RangeError) throw new BadRequestException(error.message);
        throw error;
      }
      const hasNoResponse =
        htmlToText(noResponseBody).trim() !== '' || /<img\b/i.test(noResponseBody);
      if (notes.noResponse.enabled && (!notes.noResponse.subject.trim() || !hasNoResponse)) {
        throw new BadRequestException(
          'Write the Closed - No Response subject and message, or switch it off.',
        );
      }
      if (notes.noResponse.subject.length > 200) {
        throw new BadRequestException('That text is too long.');
      }
      feedbackUrl = notes.feedbackUrl.trim() || null;
      if (feedbackUrl && !/^https?:\/\/[^\s<>"]{3,480}$/i.test(feedbackUrl)) {
        throw new BadRequestException('The feedback link must start with http:// or https://.');
      }
    }
    return this.run(s, async (client) => {
      if (input.defaultTypeId) {
        const type = await client.query(
          'SELECT 1 FROM ticket_types WHERE id = $1 AND retired_at IS NULL AND NOT is_project',
          [input.defaultTypeId],
        );
        if (!type.rowCount) throw new BadRequestException('Choose one of the ticket types.');
      }
      if (input.replyFontId) {
        const font = await client.query('SELECT 1 FROM mail_fonts WHERE id = $1', [
          input.replyFontId,
        ]);
        if (!font.rowCount) throw new BadRequestException('Choose one of the uploaded fonts.');
      }
      await client.query(
        `INSERT INTO mail_settings (organisation_id, enabled, mailbox_address, default_type_id,
                                    signature, auto_reply_enabled, auto_reply_subject,
                                    auto_reply_body, reply_font_id, read_from,
                                    resolved_note_body, feedback_url, no_response_enabled,
                                    no_response_subject, no_response_body)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $2::boolean THEN now() END,
                 $12, $13, $14, $15, $16)
         ON CONFLICT (organisation_id) DO UPDATE SET
           -- Switching email on, or pointing it at another mailbox, starts reading from now.
           read_from = CASE WHEN EXCLUDED.enabled AND (NOT mail_settings.enabled
                                 OR mail_settings.mailbox_address IS DISTINCT FROM EXCLUDED.mailbox_address
                                 OR mail_settings.read_from IS NULL)
                            THEN now() ELSE mail_settings.read_from END,
           enabled = EXCLUDED.enabled, mailbox_address = EXCLUDED.mailbox_address,
           default_type_id = EXCLUDED.default_type_id,
           signature = CASE WHEN $11::boolean THEN EXCLUDED.signature ELSE mail_settings.signature END,
           resolved_note_body = CASE WHEN $17::boolean THEN EXCLUDED.resolved_note_body ELSE mail_settings.resolved_note_body END,
           feedback_url = CASE WHEN $17::boolean THEN EXCLUDED.feedback_url ELSE mail_settings.feedback_url END,
           no_response_enabled = CASE WHEN $17::boolean THEN EXCLUDED.no_response_enabled ELSE mail_settings.no_response_enabled END,
           no_response_subject = CASE WHEN $17::boolean THEN EXCLUDED.no_response_subject ELSE mail_settings.no_response_subject END,
           no_response_body = CASE WHEN $17::boolean THEN EXCLUDED.no_response_body ELSE mail_settings.no_response_body END,
           auto_reply_enabled = EXCLUDED.auto_reply_enabled,
           auto_reply_subject = EXCLUDED.auto_reply_subject,
           auto_reply_body = EXCLUDED.auto_reply_body, reply_font_id = CASE WHEN $10::boolean THEN EXCLUDED.reply_font_id
                                ELSE mail_settings.reply_font_id END,
           updated_at = now(),
           -- A new address or a switch-off starts the health record afresh.
           failing_since = CASE WHEN mail_settings.mailbox_address IS DISTINCT FROM
                                EXCLUDED.mailbox_address OR NOT EXCLUDED.enabled
                                THEN NULL ELSE mail_settings.failing_since END`,
        [
          s.organisationId,
          input.enabled,
          address,
          input.defaultTypeId,
          signature,
          input.autoReply.enabled,
          subject || null,
          body || null,
          input.replyFontId ?? null,
          input.replyFontId !== undefined, // left out: keep the chosen font
          input.signature !== undefined, // left out: keep the signature
          notes?.resolved.trim() || null,
          feedbackUrl,
          notes?.noResponse.enabled ?? false,
          notes?.noResponse.subject.trim() || null,
          noResponseBody || null,
          notes !== undefined, // left out: keep the closing notes
        ],
      );
      await recordAudit(client, s.organisationId, {
        action: 'mail.settings_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        // The address is business information, not a secret; the templates are not logged.
        details: { enabled: input.enabled, mailbox: address, autoReply: input.autoReply.enabled },
      });
      return this.readSettings(client);
    });
  }

  /** Whether the chosen mail provider (Microsoft 365 or Google Workspace) is set up. */
  private async providerReady(): Promise<boolean> {
    if ((await this.runtime.mailProvider()) === 'google') {
      return Boolean((await this.runtime.google())?.refreshToken);
    }
    return (await this.runtime.microsoft()) !== null;
  }

  private async notConfigured(): Promise<string> {
    return (await this.runtime.mailProvider()) === 'google'
      ? GOOGLE_NOT_CONFIGURED
      : NOT_CONFIGURED;
  }

  /** Tries to reach the mailbox with the chosen provider's app. */
  async check(s: ActiveSession): Promise<MailCheckResult> {
    const settings = await this.run(s, loadMailSettings);
    if (!settings?.mailboxAddress) {
      return { ok: false, message: 'Enter the mailbox’s address and save first.' };
    }
    const connector = await this.connectors.forMailbox(settings.mailboxAddress);
    if (!connector) return { ok: false, message: await this.notConfigured() };
    try {
      await connector.check();
      return { ok: true, message: 'The mailbox can be reached and read.' };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
  }

  // ---- blocking ----------------------------------------------------------------------------

  addBlock(s: ActiveSession, patternInput: string, reason: string | null): Promise<MailBlockView> {
    const pattern = normaliseBlockPattern(patternInput);
    if (!pattern) {
      throw new BadRequestException('Enter an email address (a@b.com) or a domain (b.com).');
    }
    return this.run(s, async (client) => {
      const { rows } = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO mail_blocks (organisation_id, pattern, reason, created_by_user_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organisation_id, pattern) DO UPDATE SET reason = EXCLUDED.reason
         RETURNING id, created_at`,
        [s.organisationId, pattern, reason?.trim().slice(0, 200) || null, s.userId],
      );
      await recordAudit(client, s.organisationId, {
        action: 'mail.sender_blocked',
        ...actorOf(s),
        details: { pattern },
      });
      return {
        id: rows[0]!.id,
        pattern,
        reason: reason?.trim() || null,
        createdAt: rows[0]!.created_at.toISOString(),
      };
    });
  }

  // ---- webmail domains ---------------------------------------------------------------------

  /** The webmail domains that can't be given to one customer, with the built-in ones marked. */
  genericDomains(s: ActiveSession): Promise<GenericDomainsView> {
    return this.run(s, async (client) => ({
      domains: await loadGenericDomains(client),
      builtIn: [...PUBLIC_EMAIL_DOMAINS].sort(),
    }));
  }

  /** Adds domains to the list or takes some off it. Built-in ones can be removed and restored. */
  changeGenericDomains(
    s: ActiveSession,
    input: { add: string[]; remove: string[] },
  ): Promise<GenericDomainsView> {
    const clean = (list: string[]) => [
      ...new Set(
        list.map((d) => {
          const domain = normaliseDomain(d);
          if (!domain) throw new BadRequestException(`${d} is not a domain such as example.com.`);
          return domain;
        }),
      ),
    ];
    const add = clean(input.add);
    const remove = clean(input.remove);
    return this.run(s, async (client) => {
      const before = new Set(await loadGenericDomains(client));
      for (const domain of add) {
        if (before.has(domain)) continue;
        if (PUBLIC_EMAIL_DOMAINS.has(domain)) {
          await client.query('DELETE FROM generic_domain_overrides WHERE domain = $1', [domain]);
        } else {
          await client.query(
            `INSERT INTO generic_domain_overrides (organisation_id, domain, listed)
             VALUES ($1, $2, true)
             ON CONFLICT (organisation_id, domain) DO UPDATE SET listed = true, updated_at = now()`,
            [s.organisationId, domain],
          );
        }
      }
      for (const domain of remove) {
        if (!before.has(domain)) continue;
        if (PUBLIC_EMAIL_DOMAINS.has(domain)) {
          await client.query(
            `INSERT INTO generic_domain_overrides (organisation_id, domain, listed)
             VALUES ($1, $2, false)
             ON CONFLICT (organisation_id, domain) DO UPDATE SET listed = false, updated_at = now()`,
            [s.organisationId, domain],
          );
        } else {
          await client.query('DELETE FROM generic_domain_overrides WHERE domain = $1', [domain]);
        }
      }
      if (add.length || remove.length) {
        await recordAudit(client, s.organisationId, {
          action: 'mail.generic_domains_changed',
          ...actorOf(s),
          details: { added: add, removed: remove },
        });
      }
      return {
        domains: await loadGenericDomains(client),
        builtIn: [...PUBLIC_EMAIL_DOMAINS].sort(),
      };
    });
  }

  removeBlock(s: ActiveSession, id: string): Promise<void> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<{ pattern: string }>(
        'DELETE FROM mail_blocks WHERE id = $1 RETURNING pattern::text AS pattern',
        [id],
      );
      if (!rows[0]) throw new NotFoundException('No such blocked sender.');
      await recordAudit(client, s.organisationId, {
        action: 'mail.sender_unblocked',
        ...actorOf(s),
        details: { pattern: rows[0].pattern },
      });
    });
  }

  /**
   * Marks a ticket as spam: blocks its sender so no more tickets are made from their email,
   * and cancels the ticket (which removes the customer's details from it).
   */
  /** The closing note for resolving this ticket, filled in for the signed-in agent. */
  closingNote(s: ActiveSession, access: Access, ticket: string): Promise<{ note: string | null }> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolveForChange(client, s, access, ticket);
      const me = await client.query<{ name: string }>(
        'SELECT display_name AS name FROM users WHERE id = $1',
        [s.userId],
      );
      return { note: await resolvedNoteFor(client, id, me.rows[0]?.name ?? '') };
    });
  }

  async markSpam(s: ActiveSession, access: Access, ticket: string): Promise<TicketView> {
    if (!access.markSpam) {
      throw new ForbiddenException(
        'Marking a ticket as spam is limited to coordinators and managers. Ask one of them.',
      );
    }
    const email = await this.run(s, async (client) => {
      const id = await this.tickets.resolveForChange(client, s, access, ticket);
      const { rows } = await client.query<{
        email: string;
        channel: string;
        company_id: string | null;
      }>(
        `SELECT r.email::text AS email, t.channel::text AS channel, r.company_id
         FROM work_items w JOIN tickets t ON t.work_item_id = w.id
         JOIN requesters r ON r.id = w.requester_id AND r.erased_at IS NULL
         WHERE w.id = $1`,
        [id],
      );
      const who = rows[0];
      if (!who || who.channel !== 'email') {
        throw new BadRequestException('Only tickets that arrived by email can be marked as spam.');
      }
      // Blocking a known customer's address is for admins; agents deal with strangers.
      if (who.company_id && !access.can('organisation.configure')) {
        throw new ForbiddenException(
          'This sender is a known customer. Ask an admin to block them if you are sure.',
        );
      }
      return who.email.toLowerCase();
    });
    // Cancel first (it removes the sender's details), then block: if blocking failed the worst
    // case is a cancelled ticket, never a block without the cancel.
    const cancelled = await this.tickets.cancel(s, access, ticket);
    await this.run(s, async (client) => {
      await client.query(
        `INSERT INTO mail_blocks (organisation_id, pattern, reason, created_by_user_id)
         VALUES ($1, $2, 'Marked as spam', $3) ON CONFLICT DO NOTHING`,
        [s.organisationId, email, s.userId],
      );
      await recordAudit(client, s.organisationId, {
        action: 'ticket.marked_spam',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: cancelled.id,
        details: { blocked: email },
      });
    });
    return cancelled;
  }

  // ---- unknown senders ---------------------------------------------------------------------

  /**
   * Puts an email ticket's unknown sender into an existing customer as a contact. Every ticket
   * from that address follows (a ticket's company is its requester's), and later email from the
   * same address is matched to the customer on the spot, whatever its domain.
   */
  async linkCustomer(
    s: ActiveSession,
    access: Access,
    ticket: string,
    companyId: string,
  ): Promise<TicketView> {
    await this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const { rows } = await client.query<{
        requester_id: string | null;
        email: string | null;
        company_id: string | null;
        channel: string;
        kind: string;
      }>(
        `SELECT r.id AS requester_id, r.email::text AS email, r.company_id,
                t.channel::text AS channel, t.kind::text AS kind
         FROM work_items w JOIN tickets t ON t.work_item_id = w.id
         LEFT JOIN requesters r ON r.id = w.requester_id AND r.erased_at IS NULL
         WHERE w.id = $1`,
        [id],
      );
      const who = rows[0];
      if (!who?.requester_id || !who.email || who.channel !== 'email' || who.kind !== 'service') {
        throw new BadRequestException('Only an email ticket’s sender can be added to a customer.');
      }
      if (who.company_id) throw new ConflictException('This sender already belongs to a customer.');
      const company = (
        await client.query<{ name: string; archived_at: Date | null }>(
          'SELECT name::text AS name, archived_at FROM companies WHERE id = $1',
          [companyId],
        )
      ).rows[0];
      if (!company) throw new NotFoundException('No such customer.');
      if (company.archived_at) throw new BadRequestException('That customer is archived.');
      await client.query('UPDATE requesters SET company_id = $1 WHERE id = $2', [
        companyId,
        who.requester_id,
      ]);
      await markRequesterTicketsStale(client, [who.requester_id]);
      await recordAudit(client, s.organisationId, {
        action: 'ticket.customer_linked',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { company: company.name },
      });
    });
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      return this.tickets.load(client, id);
    });
  }

  /**
   * Makes a customer company from an email ticket's sender, who is not yet a known customer,
   * and puts the sender in it (so they and the ticket are properly matched from now on).
   * Optionally lets the sender's whole email domain match the company, but never for webmail
   * domains such as gmail.com, which would catch every stranger.
   */
  async createCustomer(
    s: ActiveSession,
    access: Access,
    ticket: string,
    input: CreateCustomerFromSenderRequest,
  ): Promise<TicketView> {
    const name = input.companyName.trim();
    if (!name || name.length > 200) throw new BadRequestException('Enter the company’s name.');
    await this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      const { rows } = await client.query<{
        requester_id: string | null;
        email: string | null;
        company_id: string | null;
      }>(
        `SELECT r.id AS requester_id, r.email::text AS email, r.company_id
         FROM work_items w LEFT JOIN requesters r ON r.id = w.requester_id AND r.erased_at IS NULL
         WHERE w.id = $1`,
        [id],
      );
      const who = rows[0];
      if (!who?.requester_id || !who.email) {
        throw new BadRequestException('This ticket has no sender to make a customer from.');
      }
      if (who.company_id) {
        throw new ConflictException('This sender already belongs to a customer.');
      }
      const domain = domainOf(who.email);
      if (input.addDomain) {
        if (!domain || (await isGenericDomain(client, domain))) {
          throw new BadRequestException(
            `${domain ?? 'That'} is a public email domain, so it can’t be given to one customer. Create the customer without the domain.`,
          );
        }
        const owner = await client.query('SELECT 1 FROM company_domains WHERE domain = $1', [
          domain,
        ]);
        if (owner.rowCount) throw new ConflictException(`${domain} already belongs to a customer.`);
      }
      const clash = await client.query('SELECT 1 FROM companies WHERE name = $1', [name]);
      if (clash.rowCount) {
        throw new ConflictException('A customer with that name already exists. Pick it instead.');
      }
      const company = await client.query<{ id: string }>(
        'INSERT INTO companies (organisation_id, name) VALUES ($1, $2) RETURNING id',
        [s.organisationId, name],
      );
      const companyId = company.rows[0]!.id;
      const moved = [who.requester_id];
      await client.query('UPDATE requesters SET company_id = $1 WHERE id = $2', [
        companyId,
        who.requester_id,
      ]);
      if (input.addDomain && domain) {
        await client.query(
          'INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, $3)',
          [s.organisationId, companyId, domain],
        );
        const others = await client.query<{ id: string }>(
          `UPDATE requesters SET company_id = $1
           WHERE company_id IS NULL AND lower(split_part(email::text, '@', 2)) = $2 RETURNING id`,
          [companyId, domain],
        );
        moved.push(...others.rows.map((r) => r.id));
      }
      await markRequesterTicketsStale(client, moved);
      await recordAudit(client, s.organisationId, {
        action: 'ticket.customer_created',
        ...actorOf(s),
        targetType: 'ticket',
        targetId: id,
        details: { company: name, domain: input.addDomain ? domain : null },
      });
    });
    return this.run(s, async (client) => {
      const id = await this.tickets.resolve(client, s, access, ticket);
      return this.tickets.load(client, id);
    });
  }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}
