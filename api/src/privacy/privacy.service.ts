import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ErasurePreview, ErasureResult, PrivacyMention } from '@supportmain/shared';
import archiver from 'archiver';
import type { Pool, PoolClient } from 'pg';
import { PassThrough, type Readable } from 'node:stream';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { FILE_STORAGE, type FileStorage } from '../files/storage';
import { cleanFileName, uniqueName } from '../tickets/conversation.service';
import { REFERENCE_SQL } from '../tickets/references';
import { exportPage, type ExportSection } from './export-page';

const NO_CONTACT = 'That contact does not exist.';
const NO_PERSON = 'That person does not exist.';
const REMOVED_MESSAGE = 'Removed at the person’s request.';
const MAX_MENTIONS = 200;

/** Matches their address, or their full name, as whole words (a PostgreSQL pattern). */
function namedPattern(contact: Contact): string {
  const name = contact.displayName?.trim() ?? '';
  const terms = [contact.email, ...(name.length >= 3 ? [name] : [])];
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return `(^|[^[:alnum:]])(${escaped.join('|')})($|[^[:alnum:]])`;
}

export interface DataExport {
  name: string;
  stream: Readable;
}

interface Contact {
  id: string;
  email: string;
  displayName: string | null;
}

/** A dataset in the export: it goes into data.json as it is, and into the page as a table. */
interface Dataset {
  key: string;
  title: string;
  rows: Record<string, unknown>[];
}

interface ExportFile {
  fileName: string;
  storageKey: string;
}

/** The current reference of the work item `w`. */
const REFERENCE = `(SELECT ${REFERENCE_SQL} FROM work_item_references r
                    WHERE r.work_item_id = w.id AND r.is_current)`;

@Injectable()
export class PrivacyService {
  private readonly logger = new Logger('Privacy');

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  private async contact(client: PoolClient, id: string, lock = false): Promise<Contact> {
    const { rows } = await client.query<Contact>(
      `SELECT id, email::text AS email, display_name AS "displayName"
       FROM requesters WHERE id = $1 AND erased_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException(NO_CONTACT);
    return rows[0];
  }

  // ---- Export ----

  async exportContact(s: ActiveSession, id: string, notes: boolean): Promise<DataExport> {
    const { datasets, files, contact } = await this.run(s, async (client) => {
      const contact = await this.contact(client, id);
      const q = async (sql: string, params: unknown[] = [id]) =>
        (await client.query<Record<string, unknown>>(sql, params)).rows;
      // Tickets they raised, are a contact on, or are copied into.
      const theirs = `SELECT w.id FROM work_items w WHERE w.requester_id = $1
        UNION SELECT work_item_id FROM ticket_contacts WHERE requester_id = $1
        UNION SELECT work_item_id FROM ticket_cc WHERE email = $2`;
      // What they wrote, and what agents sent on their tickets. Never another customer's words.
      // On other people's tickets only what was sent since they joined, and never the notes.
      const shared = `(m.author_requester_id = $1
        OR (m.author_requester_id IS NULL AND (
              (w.requester_id = $1 AND (m.kind = 'reply' OR $3))
              OR (m.kind = 'reply' AND (
                    EXISTS (SELECT 1 FROM ticket_contacts tc WHERE tc.work_item_id = w.id
                              AND tc.requester_id = $1 AND m.created_at >= tc.created_at)
                    OR EXISTS (SELECT 1 FROM ticket_cc c WHERE c.work_item_id = w.id
                                 AND c.email = $2 AND m.created_at >= c.created_at))))))`;
      const datasets: Dataset[] = [
        {
          key: 'contact',
          title: 'Contact details',
          rows: await q(
            `SELECT r.email::text AS email, r.display_name AS name, r.phone, r.vip,
                    c.name::text AS customer, r.created_at AS "addedOn"
             FROM requesters r LEFT JOIN companies c ON c.id = r.company_id WHERE r.id = $1`,
          ),
        },
        {
          key: 'sites',
          title: 'Sites they are a contact for',
          rows: await q(
            `SELECT st.name, st.address FROM site_contacts sc
             JOIN company_sites st ON st.id = sc.site_id WHERE sc.requester_id = $1
             ORDER BY st.name`,
          ),
        },
        {
          key: 'tickets',
          title: 'Tickets',
          rows: await q(
            `SELECT ${REFERENCE} AS reference, w.subject, w.status::text AS status,
                    w.created_at AS opened, w.closed_at AS closed
             FROM work_items w WHERE w.id IN (${theirs}) ORDER BY w.created_at`,
            [id, contact.email],
          ),
        },
        {
          key: 'messages',
          title: 'Messages',
          rows: await q(
            `SELECT ${REFERENCE} AS reference, m.created_at AS sent,
                    CASE WHEN m.author_requester_id IS NOT NULL THEN 'This person'
                         ELSE u.display_name END AS "from",
                    CASE WHEN m.kind = 'note' THEN 'Internal note' ELSE 'Message' END AS type,
                    m.body AS text
             FROM messages m JOIN work_items w ON w.id = m.work_item_id
               LEFT JOIN users u ON u.id = m.author_user_id
             WHERE ${shared}
             ORDER BY m.created_at`,
            [id, contact.email, notes],
          ),
        },
        {
          key: 'emails',
          title: 'Emails received from their address',
          rows: await q(
            `SELECT created_at AS received, internet_message_id AS "messageId",
                    ignored_reason AS "setAsideBecause"
             FROM mail_messages WHERE from_address = $1 ORDER BY created_at`,
            [contact.email],
          ),
        },
        {
          key: 'blocked',
          title: 'Blocked senders list',
          rows: await q(
            `SELECT pattern::text AS address, reason, created_at AS "addedOn"
             FROM mail_blocks WHERE pattern = $1`,
            [contact.email],
          ),
        },
      ];
      const files = (await q(
        `SELECT a.file_name AS "fileName", a.storage_key AS "storageKey"
         FROM attachments a JOIN messages m ON m.id = a.message_id
         WHERE m.author_requester_id = $1 AND a.scan_status = 'clean'
         ORDER BY a.created_at, a.id`,
      )) as unknown as ExportFile[];
      await recordAudit(client, s.organisationId, {
        action: 'contact.exported',
        ...actorOf(s),
        targetType: 'contact',
        targetId: id,
        details: { files: files.length, internalNotes: notes },
      });
      return { datasets, files, contact };
    });
    return this.zip(`Data held about ${contact.displayName ?? contact.email}`, datasets, files);
  }

  async exportPerson(s: ActiveSession, userId: string, notes: boolean): Promise<DataExport> {
    const { datasets, files, name } = await this.run(s, async (client) => {
      const q = async (sql: string, params: unknown[] = [userId]) =>
        (await client.query<Record<string, unknown>>(sql, params)).rows;
      const profile = await q(
        `SELECT u.display_name AS name, u.email::text AS email, u.job_title AS "jobTitle",
                u.status, u.created_at AS "addedOn", u.signature
         FROM users u WHERE u.id = $1 AND u.status <> 'deleted'`,
      );
      if (!profile[0]) throw new NotFoundException(NO_PERSON);
      const datasets: Dataset[] = [
        { key: 'profile', title: 'Account', rows: profile },
        {
          key: 'places',
          title: 'Teams and roles',
          rows: await q(
            `SELECT n.name AS "group", 'member' AS role FROM memberships m
               JOIN tree_nodes n ON n.id = m.node_id WHERE m.user_id = $1
             UNION ALL
             SELECT n.name, g.role::text FROM role_grants g
               LEFT JOIN tree_nodes n ON n.id = g.node_id WHERE g.user_id = $1`,
          ),
        },
        {
          key: 'signIns',
          title: 'Sign-in sessions',
          rows: await q(
            `SELECT created_at AS "signedIn", last_seen_at AS "lastSeen", ip_address AS "ipAddress",
                    user_agent AS browser, auth_method AS method
             FROM sessions WHERE user_id = $1 ORDER BY created_at`,
          ),
        },
        {
          key: 'computers',
          title: 'Paired computers',
          rows: await q(
            `SELECT name, created_at AS paired, last_seen_at AS "lastSeen", revoked_at AS unpaired
             FROM desktop_devices WHERE user_id = $1 ORDER BY created_at`,
          ),
        },
        {
          key: 'tickets',
          title: 'Tickets assigned to them',
          rows: await q(
            `SELECT ${REFERENCE} AS reference, w.subject, w.status::text AS status
             FROM work_items w WHERE w.assignee_user_id = $1 ORDER BY w.created_at`,
          ),
        },
        {
          key: 'messages',
          title: 'Messages they wrote',
          rows: await q(
            `SELECT ${REFERENCE} AS reference, m.created_at AS sent, m.kind::text AS type,
                    m.body AS text
             FROM messages m JOIN work_items w ON w.id = m.work_item_id
             WHERE m.author_user_id = $1 AND (m.kind = 'reply' OR $2) ORDER BY m.created_at`,
            [userId, notes],
          ),
        },
        {
          key: 'time',
          title: 'Time logged',
          rows: await q(
            `SELECT ${REFERENCE} AS reference, t.started_at AS start, t.ended_at AS "end",
                    t.duration_minutes AS minutes, t.billable, t.note
             FROM time_entries t JOIN work_items w ON w.id = t.work_item_id
             WHERE t.user_id = $1 ORDER BY t.started_at`,
          ),
        },
        {
          key: 'tasks',
          title: 'Personal tasks',
          rows: await q(
            `SELECT title, due_date::text AS due, done_at AS done, created_at AS added
             FROM personal_tasks WHERE user_id = $1 ORDER BY created_at`,
          ),
        },
        {
          key: 'notifications',
          title: 'Notifications',
          rows: await q(
            // Their text can quote notes, so it follows the same choice.
            `SELECT created_at AS sent, title, CASE WHEN $2 THEN body ELSE '' END AS body
             FROM notifications WHERE user_id = $1 ORDER BY created_at`,
            [userId, notes],
          ),
        },
        {
          key: 'activity',
          title: 'Activity log entries',
          rows: await q(
            `SELECT occurred_at AS "when", action, ip_address AS "ipAddress"
             FROM audit_events WHERE actor_user_id = $1 OR real_actor_user_id = $1
             ORDER BY occurred_at`,
          ),
        },
      ];
      const files = (await q(
        `SELECT a.file_name AS "fileName", a.storage_key AS "storageKey"
         FROM attachments a JOIN messages m ON m.id = a.message_id
         WHERE m.author_user_id = $1 AND a.scan_status = 'clean' AND (m.kind = 'reply' OR $2)
         ORDER BY a.created_at, a.id`,
        [userId, notes],
      )) as unknown as ExportFile[];
      await recordAudit(client, s.organisationId, {
        action: 'user.exported',
        ...actorOf(s),
        targetType: 'user',
        targetId: userId,
        details: { files: files.length, internalNotes: notes },
      });
      return { datasets, files, name: String(profile[0].name) };
    });
    return this.zip(`Data held about ${name}`, datasets, files);
  }

  /** index.html to read, data.json for software, and the files, added one at a time. */
  private zip(title: string, datasets: Dataset[], files: ExportFile[]): DataExport {
    const used = new Set<string>();
    const queue = files.map((f) => ({
      ...f,
      as: `files/${uniqueName(cleanFileName(f.fileName), used)}`,
    }));
    const sections: ExportSection[] = datasets.map((d) => {
      const columns = Object.keys(d.rows[0] ?? {});
      return { title: d.title, columns, rows: d.rows.map((r) => columns.map((c) => r[c])) };
    });
    sections.push({ title: 'Files', columns: ['File'], rows: queue.map((f) => [f.as]) });

    const archive = archiver('zip', { zlib: { level: 6 } });
    const out = new PassThrough();
    let source: Readable | null = null;
    const fail = (e: Error) => {
      archive.abort();
      out.destroy(e);
    };
    // Each file is opened only when it is its turn, so a missing one fails the download
    // instead of crashing the server.
    let waiting = 2;
    const addNext = () => {
      if (waiting > 0 && --waiting > 0) return;
      const f = queue.shift();
      if (!f) {
        archive.finalize().catch(fail);
        return;
      }
      source = this.storage.open(f.storageKey);
      source.on('error', fail);
      archive.append(source, { name: f.as });
    };
    archive.on('error', fail);
    archive.on('entry', addNext);
    out.on('close', () => {
      archive.abort();
      source?.destroy();
    });
    archive.pipe(out);
    archive.append(exportPage(title, sections), { name: 'index.html' });
    archive.append(
      JSON.stringify(Object.fromEntries(datasets.map((d) => [d.key, d.rows])), null, 2),
      { name: 'data.json' },
    );
    return { name: `data-export-${new Date().toISOString().slice(0, 10)}.zip`, stream: out };
  }

  // ---- Deletion ----

  preview(s: ActiveSession, id: string): Promise<ErasurePreview> {
    return this.run(s, async (client) => this.describe(client, await this.contact(client, id)));
  }

  private async describe(client: PoolClient, contact: Contact): Promise<ErasurePreview> {
    const counts = await client.query<{
      tickets: number;
      messages: number;
      files: number;
      blocked: boolean;
    }>(
      `SELECT
         (SELECT count(*)::int FROM work_items WHERE requester_id = $1) AS tickets,
         (SELECT count(*)::int FROM messages WHERE author_requester_id = $1) AS messages,
         (SELECT count(*)::int FROM attachments a JOIN messages m ON m.id = a.message_id
           WHERE m.author_requester_id = $1 AND a.scan_status <> 'removed') AS files,
         EXISTS (SELECT 1 FROM mail_blocks WHERE pattern = $2) AS blocked`,
      [contact.id, contact.email],
    );
    const sites = await client.query<{ name: string }>(
      `SELECT st.name FROM site_contacts sc JOIN company_sites st ON st.id = sc.site_id
       WHERE sc.requester_id = $1 AND st.archived_at IS NULL
         AND (SELECT count(*) FROM site_contacts o WHERE o.site_id = sc.site_id) = 1
       ORDER BY st.name`,
      [contact.id],
    );
    return {
      email: contact.email,
      displayName: contact.displayName,
      ...counts.rows[0]!,
      onlyContactFor: sites.rows.map((r) => r.name),
      ...(await this.mentions(client, contact)),
    };
  }

  /**
   * Where text someone else wrote still names them: their address, or their full name. Deleting
   * can't safely rewrite other people's words, so these are listed for a person to check.
   */
  private async mentions(
    client: PoolClient,
    contact: Contact,
  ): Promise<{ mentions: PrivacyMention[]; moreMentions: boolean }> {
    const pattern = namedPattern(contact);
    const { rows } = await client.query<PrivacyMention>(
      `SELECT DISTINCT reference, title, "where" FROM (
         SELECT ${REFERENCE} AS reference, w.subject AS title, 'Subject' AS "where"
           FROM work_items w WHERE w.subject ~* $1
         UNION ALL
         SELECT ${REFERENCE}, w.subject, CASE WHEN m.kind = 'note' THEN 'Internal note' ELSE 'Message' END
           FROM messages m JOIN work_items w ON w.id = m.work_item_id
           WHERE m.author_requester_id IS DISTINCT FROM $2 AND (m.body ~* $1 OR m.body_html ~* $1)
         UNION ALL
         SELECT ${REFERENCE}, w.subject, 'Time entry note'
           FROM time_entries t JOIN work_items w ON w.id = t.work_item_id WHERE t.note ~* $1
         UNION ALL
         SELECT ${REFERENCE}, w.subject, 'Project subtask'
           FROM project_subtasks p JOIN work_items w ON w.id = p.work_item_id
           WHERE p.title ~* $1 OR p.owner_external ~* $1
         UNION ALL
         SELECT ${REFERENCE}, w.subject, 'Project phase'
           FROM project_phases p JOIN work_items w ON w.id = p.work_item_id WHERE p.name ~* $1
         UNION ALL
         SELECT NULL, c.name::text, 'Customer name or notes' FROM companies c
           WHERE c.name::text ~* $1 OR c.notes ~* $1
         UNION ALL
         SELECT NULL, st.name, 'Site notes' FROM company_sites st
           WHERE st.notes ~* $1 OR st.name ~* $1 OR st.address ~* $1
       ) found ORDER BY reference NULLS LAST, "where" LIMIT ${MAX_MENTIONS + 1}`,
      [pattern, contact.id],
    );
    return { mentions: rows.slice(0, MAX_MENTIONS), moreMentions: rows.length > MAX_MENTIONS };
  }

  /**
   * Removes a contact's name, address, phone number and what they sent. Their tickets, the
   * team's replies, time and billing stay, under "Former contact". It can't be undone here;
   * older backups still hold them until they age out.
   */
  async erase(s: ActiveSession, id: string): Promise<ErasureResult> {
    const { keys, mentions, moreMentions } = await this.run(s, async (client) => {
      const contact = await this.contact(client, id, true);
      const { mentions, moreMentions } = await this.describe(client, contact);
      const files = await client.query<{ key: string }>(
        `SELECT a.storage_key AS key FROM attachments a JOIN messages m ON m.id = a.message_id
         WHERE m.author_requester_id = $1`,
        [id],
      );
      await client.query(
        `DELETE FROM notifications
         WHERE (title || ' ' || body) ~* $2
            OR (kind = 'reply' AND ticket_id IN (
                  SELECT work_item_id FROM messages WHERE author_requester_id = $1))`,
        [id, namedPattern(contact)],
      );
      const messages = await client.query(
        'UPDATE messages SET body = $2, body_html = NULL WHERE author_requester_id = $1',
        [id, REMOVED_MESSAGE],
      );
      // History, the audit log, file names and the contact row itself (migration 0106), before
      // their copies and contact places go, since it uses those to find their tickets.
      await client.query('SELECT app_erase_requester($1, $2, $3, $4, $5)', [
        id,
        actorOf(s).actorUserId ?? null,
        actorOf(s).realActorUserId ?? null,
        messages.rowCount ?? 0,
        files.rowCount ?? 0,
      ]);
      // What was sent no longer keeps their address, nor a reply that was addressed to them.
      // A reply still waiting goes to the people copied in instead; with none it is given up.
      await client.query(
        `WITH o AS (
           SELECT id, sent_at IS NULL AND failed_at IS NULL AS waiting,
                  lower($1) = ANY (SELECT lower(a) FROM unnest(to_addresses) a) AS theirs,
                  ARRAY(SELECT a FROM unnest(to_addresses) a WHERE lower(a) <> lower($1)) AS t,
                  ARRAY(SELECT a FROM unnest(cc_addresses) a WHERE lower(a) <> lower($1)) AS c
           FROM mail_outbox
           WHERE lower($1) = ANY (SELECT lower(a) FROM unnest(to_addresses || cc_addresses) a)
         )
         UPDATE mail_outbox m SET
           to_addresses = CASE WHEN o.waiting AND cardinality(o.t) = 0 THEN o.c ELSE o.t END,
           cc_addresses = CASE WHEN o.waiting AND cardinality(o.t) = 0 THEN '{}' ELSE o.c END,
           body = CASE WHEN o.theirs AND NOT (o.waiting AND cardinality(o.c) > 0)
                       THEN '' ELSE m.body END,
           body_html = CASE WHEN o.theirs AND NOT (o.waiting AND cardinality(o.c) > 0)
                            THEN NULL ELSE m.body_html END,
           failed_at = CASE WHEN o.waiting AND cardinality(o.t) + cardinality(o.c) = 0
                            THEN now() ELSE m.failed_at END,
           last_error = NULL
         FROM o WHERE o.id = m.id`,
        [contact.email],
      );
      await client.query('DELETE FROM ticket_cc WHERE email = $1', [contact.email]);
      await client.query('DELETE FROM ticket_contacts WHERE requester_id = $1', [id]);
      await client.query('DELETE FROM site_contacts WHERE requester_id = $1', [id]);
      await client.query(
        'UPDATE companies SET billing_contact_id = NULL WHERE billing_contact_id = $1',
        [id],
      );
      await client.query('UPDATE mail_messages SET from_address = NULL WHERE from_address = $1', [
        contact.email,
      ]);
      return { keys: files.rows.map((r) => r.key), mentions, moreMentions };
    });
    // Only once the database change is certain.
    let filesLeft = 0;
    for (const key of keys) {
      try {
        await this.storage.remove(key);
      } catch (error) {
        filesLeft += 1;
        this.logger.error(`Could not delete the stored file ${key}: ${String(error)}`);
      }
    }
    return { mentions, moreMentions, filesLeft };
  }
}
