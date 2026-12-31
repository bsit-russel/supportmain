import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { FILE_STORAGE, type FileStorage } from '../files/storage';
import { NotificationsService } from '../realtime/notifications.service';
import { currentReference } from '../tickets/references';
import { VIRUS_SCANNER, type VirusScanner } from './scanner';

const SWEEP_EVERY_MS = 60_000;
/** Files tried per organisation per sweep. */
const BATCH = 20;
/** After this many failed tries a file is left alone and the admins are told once. */
const MAX_TRIES = 30;

interface Pending {
  id: string;
  fileName: string;
  storageKey: string;
  workItemId: string;
}

/**
 * Tries again the files the scanner could not be reached for.
 * The ticket is made anyway, but such a file can't be downloaded or emailed on until it passes.
 * A file that turns out infected is deleted from disk (its row stays, marked removed) and the admins are told.
 */
@Injectable()
export class ScanSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('ScanSweep');
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(VIRUS_SCANNER) private readonly scanner: VirusScanner,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** One pass over every organisation. Returns how many files were settled (passed or removed). */
  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let settled = 0;
    try {
      const { rows } = await this.pool.query<{ id: string }>('SELECT app_organisation_ids() AS id');
      for (const org of rows) {
        try {
          settled += await this.sweepOrganisation(org.id);
        } catch (error) {
          this.log.warn(`Virus scan sweep failed for one organisation: ${String(error)}`);
        }
      }
    } finally {
      this.running = false;
    }
    return settled;
  }

  async sweepOrganisation(organisationId: string): Promise<number> {
    // Scanning was switched off on purpose: files still waiting count as clean from now on.
    if (!this.scanner.enabled) {
      return withOrganisation(this.pool, organisationId, async (client) => {
        const done = await client.query(
          "UPDATE attachments SET scan_status = 'clean' WHERE scan_status = 'pending'",
        );
        return done.rowCount ?? 0;
      });
    }
    const pending = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<Pending>(
        `SELECT a.id, a.file_name AS "fileName", a.storage_key AS "storageKey",
                m.work_item_id AS "workItemId"
         FROM attachments a JOIN messages m ON m.id = a.message_id
         WHERE a.scan_status = 'pending' AND a.scan_tries < ${MAX_TRIES}
         ORDER BY a.scan_tries, a.created_at LIMIT ${BATCH}`,
      );
      return rows;
    });
    let settled = 0;
    for (const file of pending) {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of this.storage.open(file.storageKey)) chunks.push(chunk as Buffer);
      } catch {
        continue; // the file is missing; leave it pending
      }
      const result = await this.scanner.scan(Buffer.concat(chunks));
      let gaveUp = false;
      await withOrganisation(this.pool, organisationId, async (client) => {
        if (result.status === 'clean') {
          await client.query(
            "UPDATE attachments SET scan_status = 'clean' WHERE id = $1 AND scan_status = 'pending'",
            [file.id],
          );
          settled += 1;
        } else if (result.status === 'infected') {
          await client.query("UPDATE attachments SET scan_status = 'removed' WHERE id = $1", [
            file.id,
          ]);
          settled += 1;
        } else {
          const tries = await client.query<{ scan_tries: number }>(
            'UPDATE attachments SET scan_tries = scan_tries + 1 WHERE id = $1 RETURNING scan_tries',
            [file.id],
          );
          gaveUp = tries.rows[0]?.scan_tries === MAX_TRIES;
        }
      });
      if (gaveUp) {
        await this.tellAdmins(
          organisationId,
          'A file could not be virus scanned',
          `“${file.fileName.slice(0, 100)}” could not be scanned after ${MAX_TRIES} tries and stays locked.`,
        );
      }
      if (result.status === 'infected') {
        await this.storage.remove(file.storageKey);
        const reference = await withOrganisation(this.pool, organisationId, (client) =>
          currentReference(client, file.workItemId).catch(() => null),
        );
        await this.tellAdmins(
          organisationId,
          reference ? `A virus was blocked on #${reference}` : 'A virus was blocked',
          `“${file.fileName.slice(0, 100)}” was removed: ${result.signature.slice(0, 100)}.`,
          reference ? { id: file.workItemId, reference } : undefined,
        );
      }
    }
    return settled;
  }

  private async tellAdmins(
    organisationId: string,
    title: string,
    body: string,
    ticket?: { id: string; reference: string },
  ) {
    try {
      const admins = await withOrganisation(this.pool, organisationId, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `SELECT DISTINCT u.id FROM users u JOIN role_grants g ON g.user_id = u.id
           WHERE g.role = 'global_admin' AND u.status = 'active'`,
        );
        return rows.map((r) => r.id);
      });
      await this.notifications.notify(
        admins.map((userId) => ({
          organisationId,
          userId,
          kind: 'mail' as const,
          title,
          body,
          ...(ticket ? { ticketId: ticket.id, ticketReference: ticket.reference } : {}),
        })),
      );
    } catch (error) {
      this.log.warn(`Could not tell the admins about a blocked file: ${String(error)}`);
    }
  }
}
