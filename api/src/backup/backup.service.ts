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
import type { BackupRunView, BackupsView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { ReadStream } from 'node:fs';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AdminService } from '../admin/admin.service';
import { actorOf, recordAudit } from '../audit/audit';
import { encryptSecret } from '../auth/mfa';
import type { ActiveSession } from '../auth/sessions';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService } from '../realtime/notifications.service';
import type { BackupSettingsInput } from './backup.controller';
import { DOWNLOAD_MINUTES } from './downloads';
import { smbProblem } from './targets';

const TICK_MS = 15_000;

interface Settings {
  passphrase_enc: string | null;
  enabled: boolean;
  run_at: string;
  keep_daily: number;
  keep_weekly: number;
  target_type: 'none' | 'path' | 'smb';
  target_path: string | null;
  smb_host: string | null;
  smb_share: string | null;
  smb_folder: string | null;
  smb_user: string | null;
  smb_password_enc: string | null;
}

const DEFAULTS: Settings = {
  passphrase_enc: null,
  enabled: true,
  run_at: '01:00',
  keep_daily: 7,
  keep_weekly: 4,
  target_type: 'none',
  target_path: null,
  smb_host: null,
  smb_share: null,
  smb_folder: null,
  smb_user: null,
  smb_password_enc: null,
};

const REQUEST_ACTIONS = {
  backup: 'backup.requested',
  test: 'backup.tested',
  restore: 'backup.restore_requested',
  download: 'backup.download_requested',
} as const;

async function settingsOf(client: PoolClient): Promise<Settings> {
  const { rows } = await client.query<Settings>(
    'SELECT *, run_at::text AS run_at FROM backup_settings',
  );
  return rows[0] ?? DEFAULTS;
}

/**
 * The web side of backups. The API can't read the whole database or reach the NAS: it keeps
 * the settings, adds requests for the backup service (runner.ts) and tells the super admins
 * when a backup fails or none has worked for two days.
 */
@Injectable()
export class BackupService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Backups');
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly notifications: NotificationsService,
    private readonly admin: AdminService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    this.timer = setInterval(
      () => void this.tick().catch((error) => this.log.warn(`Backup sweep failed: ${error}`)),
      TICK_MS,
    );
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** A backup holds every organisation's data, so it is only offered when there is just one. */
  private async only(s: ActiveSession): Promise<void> {
    const { rows } = await this.pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    if (rows[0]?.id !== s.organisationId) {
      throw new ForbiddenException(
        'This server holds more than one organisation: back it up from the server instead.',
      );
    }
  }

  async view(s: ActiveSession): Promise<BackupsView> {
    await this.only(s);
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const settings = await settingsOf(client);
      const runs = await client.query<{
        id: string;
        kind: BackupRunView['kind'];
        trigger: BackupRunView['trigger'];
        state: BackupRunView['state'];
        step: string;
        message: string;
        file_name: string | null;
        size_bytes: string | null;
        copy_state: BackupRunView['copyState'];
        copy_message: string;
        requested_at: Date;
        finished_at: Date | null;
        name: string | null;
      }>(
        `SELECT r.*, u.display_name AS name FROM backup_runs r
         LEFT JOIN users u ON u.id = r.requested_by
         -- Downloads don't push backups off the list: only the newest one is shown.
         WHERE r.kind <> 'download' OR r.id = (SELECT id FROM backup_runs
           WHERE kind = 'download' ORDER BY requested_at DESC LIMIT 1)
         ORDER BY r.requested_at DESC LIMIT 10`,
      );
      const files = await client.query<{
        location: 'local' | 'remote';
        name: string;
        size_bytes: string;
      }>(
        // Newest first; the name ends with the date and time. The ID before them can be all
        // digits too, so the match is tied to the end.
        `SELECT location, name, size_bytes FROM backup_files
         ORDER BY substring(name from '([0-9]{8}-[0-9]{6})(?:-before-restore)?[.]smbk$') DESC,
           location`,
      );
      return {
        settings: {
          hasPassphrase: settings.passphrase_enc !== null,
          enabled: settings.enabled,
          runAt: settings.run_at.slice(0, 5),
          keepDaily: settings.keep_daily,
          keepWeekly: settings.keep_weekly,
          targetType: settings.target_type,
          targetPath: settings.target_path ?? '',
          smbHost: settings.smb_host ?? '',
          smbShare: settings.smb_share ?? '',
          smbFolder: settings.smb_folder ?? '',
          smbUser: settings.smb_user ?? '',
          hasSmbPassword: settings.smb_password_enc !== null,
        },
        runs: runs.rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          trigger: r.trigger,
          state: r.state,
          step: r.step,
          message: r.message,
          fileName: r.file_name,
          sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
          copyState: r.copy_state,
          copyMessage: r.copy_message,
          requestedAt: r.requested_at.toISOString(),
          finishedAt: r.finished_at?.toISOString() ?? null,
          requestedBy: r.name,
        })),
        files: files.rows.map((f) => ({
          location: f.location,
          name: f.name,
          sizeBytes: Number(f.size_bytes),
        })),
      };
    });
  }

  async save(s: ActiveSession, input: BackupSettingsInput): Promise<void> {
    await this.only(s);
    const before = await withOrganisation(this.pool, s.organisationId, settingsOf);
    const smb = input.targetType === 'smb';
    const path = input.targetType === 'path';
    if (path && !input.targetPath.startsWith('/')) {
      throw new BadRequestException('Type the full folder path, such as /mnt/nas/supportmain.');
    }
    if (smb) {
      const problem = smbProblem({
        host: input.smbHost,
        share: input.smbShare,
        folder: input.smbFolder,
        user: input.smbUser,
        password: input.smbPassword,
      });
      if (problem) throw new BadRequestException(problem);
    }
    const moved =
      input.targetType !== before.target_type ||
      (path && input.targetPath !== before.target_path) ||
      (smb &&
        (input.smbHost !== before.smb_host ||
          input.smbShare !== before.smb_share ||
          input.smbFolder !== (before.smb_folder ?? '') ||
          input.smbUser !== (before.smb_user ?? '') ||
          input.smbPassword !== undefined));
    const fewer =
      input.keepDaily < before.keep_daily ||
      input.keepWeekly < before.keep_weekly ||
      (before.enabled && !input.enabled);
    // A stolen session must not be able to send a copy of everything somewhere else, or thin
    // out or stop the backups.
    if (input.passphrase !== undefined || moved || fewer) {
      await this.admin.confirmIdentity(s, s.realUserId, input.password ?? '');
    }
    const key = this.config.mfaEncryptionKey;
    const passphrase = input.passphrase
      ? encryptSecret(input.passphrase, key)
      : before.passphrase_enc;
    // The saved NAS password is for that NAS only: a different one needs its own.
    const sameNas = smb && input.smbHost === before.smb_host && input.smbUser === before.smb_user;
    const smbPassword = !smb
      ? null
      : input.smbPassword !== undefined
        ? encryptSecret(input.smbPassword, key)
        : sameNas
          ? before.smb_password_enc
          : null;
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `INSERT INTO backup_settings (organisation_id, passphrase_enc, enabled, run_at, keep_daily,
           keep_weekly, target_type, target_path, smb_host, smb_share, smb_folder, smb_user,
           smb_password_enc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (organisation_id) DO UPDATE SET passphrase_enc = $2, enabled = $3, run_at = $4,
           keep_daily = $5, keep_weekly = $6, target_type = $7, target_path = $8, smb_host = $9,
           smb_share = $10, smb_folder = $11, smb_user = $12, smb_password_enc = $13,
           updated_at = now()`,
        [
          s.organisationId,
          passphrase,
          input.enabled,
          input.runAt,
          input.keepDaily,
          input.keepWeekly,
          input.targetType,
          path ? input.targetPath : null,
          smb ? input.smbHost : null,
          smb ? input.smbShare : null,
          smb ? input.smbFolder : null,
          smb ? input.smbUser : null,
          smbPassword,
        ],
      );
      await recordAudit(client, s.organisationId, {
        action: 'backup.settings_changed',
        ...actorOf(s),
        // Where copies go is worth knowing afterwards; passwords are never logged.
        details: {
          passwordChanged: input.passphrase !== undefined,
          target: path ? input.targetPath : smb ? `//${input.smbHost}/${input.smbShare}` : 'none',
          enabled: input.enabled,
          keepDaily: input.keepDaily,
          keepWeekly: input.keepWeekly,
        },
      });
    });
  }

  private async queue(
    s: ActiveSession,
    kind: 'backup' | 'restore' | 'test' | 'download',
    values: {
      fileName?: string;
      location?: string;
      passphraseEnc?: string;
      mailOff?: boolean;
    } = {},
  ): Promise<void> {
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      // Two presses at once take turns here, so only one run is ever waiting.
      await client.query('SELECT pg_advisory_xact_lock(472002)');
      const busy = await client.query(
        "SELECT 1 FROM backup_runs WHERE state IN ('requested', 'running')",
      );
      if (busy.rowCount) {
        throw new ConflictException('A backup or restore is busy. Wait for it to finish.');
      }
      await client.query(
        `INSERT INTO backup_runs (organisation_id, kind, file_name, location, passphrase_enc,
           requested_by, mail_off)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          s.organisationId,
          kind,
          values.fileName ?? null,
          values.location ?? null,
          values.passphraseEnc ?? null,
          s.realUserId,
          values.mailOff ?? false,
        ],
      );
      await recordAudit(client, s.organisationId, {
        action: REQUEST_ACTIONS[kind],
        ...actorOf(s),
        details: values.fileName ? { file: values.fileName } : {},
      });
    });
  }

  async request(s: ActiveSession, kind: 'backup' | 'test'): Promise<void> {
    await this.only(s);
    const settings = await withOrganisation(this.pool, s.organisationId, settingsOf);
    if (kind === 'backup' && !settings.passphrase_enc) {
      throw new ConflictException('Set a backup password first.');
    }
    if (kind === 'test' && settings.target_type === 'none') {
      throw new ConflictException('Choose and save a second place first.');
    }
    await this.queue(s, kind);
  }

  async restore(
    s: ActiveSession,
    input: {
      name: string;
      location: 'local' | 'remote';
      passphrase: string;
      password?: string;
      mailOff?: boolean;
    },
  ): Promise<void> {
    await this.only(s);
    await this.admin.confirmIdentity(s, s.realUserId, input.password ?? '');
    const known = await withOrganisation(this.pool, s.organisationId, (client) =>
      client.query('SELECT 1 FROM backup_files WHERE name = $1 AND location = $2', [
        input.name,
        input.location,
      ]),
    );
    if (!known.rowCount) throw new BadRequestException('That backup is not there any more.');
    await this.queue(s, 'restore', {
      fileName: input.name,
      location: input.location,
      mailOff: input.mailOff,
      passphraseEnc: encryptSecret(input.passphrase, this.config.mfaEncryptionKey),
    });
  }

  /**
   * Asks the backup service for a copy to download. A backup holds everything, so it takes
   * the person's own password, as a restore does.
   */
  async download(
    s: ActiveSession,
    input: { name: string; location: 'local' | 'remote'; password?: string },
  ): Promise<void> {
    await this.only(s);
    await this.admin.confirmIdentity(s, s.realUserId, input.password ?? '');
    const known = await withOrganisation(this.pool, s.organisationId, (client) =>
      client.query('SELECT 1 FROM backup_files WHERE name = $1 AND location = $2', [
        input.name,
        input.location,
      ]),
    );
    if (!known.rowCount) throw new BadRequestException('That backup is not there any more.');
    await this.queue(s, 'download', { fileName: input.name, location: input.location });
  }

  /** The prepared copy, once, and only for the person who asked for it. */
  async downloadFile(
    s: ActiveSession,
    id: string,
  ): Promise<{ name: string; size: number; stream: ReadStream }> {
    await this.only(s);
    const gone = new NotFoundException('That download is no longer there. Ask for it again.');
    const name = await withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{ file_name: string }>(
        `SELECT file_name FROM backup_runs
         WHERE id = $1 AND kind = 'download' AND state = 'succeeded' AND requested_by = $2
           AND finished_at > now() - make_interval(mins => $3)`,
        [id, s.realUserId, DOWNLOAD_MINUTES],
      );
      return rows[0]?.file_name;
    });
    if (!name) throw gone;
    const path = join(this.config.downloadsDir, id);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!file) throw gone;
    try {
      const { size } = await file.stat();
      await withOrganisation(this.pool, s.organisationId, (client) =>
        recordAudit(client, s.organisationId, {
          action: 'backup.downloaded',
          ...actorOf(s),
          details: { file: name },
        }),
      );
      // Removed now; the open handle still reads it, and a second request finds nothing.
      await rm(path, { force: true });
      return { name, size, stream: file.createReadStream() };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  /** Watches for failures and silence, and tells the super admins. */
  async tick(now = new Date()): Promise<void> {
    const { rows } = await this.pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    const org = rows[0]?.id;
    if (!org) return;
    const messages = await withOrganisation(this.pool, org, async (client) => {
      const found: { title: string; body: string }[] = [];
      // A request nobody picked up means the backup service is not running.
      await client.query(
        `UPDATE backup_runs SET state = 'failed', finished_at = $1, passphrase_enc = NULL,
           message = 'The backup service did not answer. On the server, run: docker compose up -d backup'
         WHERE state = 'requested' AND requested_at < $1::timestamptz - interval '10 minutes'
           AND NOT EXISTS (SELECT 1 FROM backup_runs WHERE state = 'running')`,
        [now],
      );
      const failed = await client.query<{ kind: string; message: string }>(
        `UPDATE backup_runs SET notified_at = $1
         WHERE state = 'failed' AND notified_at IS NULL AND kind IN ('backup', 'restore')
         RETURNING kind, message`,
        [now],
      );
      for (const run of failed.rows) {
        found.push({
          title: run.kind === 'restore' ? 'A restore failed' : 'A backup failed',
          body: run.message.slice(0, 300),
        });
      }
      const silent = await client.query(
        `SELECT 1 FROM backup_settings s
         WHERE s.enabled AND s.passphrase_enc IS NOT NULL
           AND s.updated_at < $1::timestamptz - interval '2 days'
           AND NOT EXISTS (SELECT 1 FROM backup_runs r WHERE r.kind = 'backup'
                 AND r.requested_at > $1::timestamptz - interval '2 days')
           AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.kind = 'backup'
                 AND n.created_at > $1::timestamptz - interval '1 day')`,
        [now],
      );
      if (silent.rowCount && !found.length) {
        found.push({
          title: 'No backup for two days',
          body: 'The backup service may not be running. On the server, run: docker compose up -d backup',
        });
      }
      return found;
    });
    if (!messages.length) return;
    const admins = await withOrganisation(this.pool, org, async (client) => {
      const result = await client.query<{ id: string }>(
        `SELECT DISTINCT u.id FROM users u JOIN role_grants g ON g.user_id = u.id
         WHERE g.role = 'global_admin' AND u.status = 'active'`,
      );
      return result.rows.map((r) => r.id);
    });
    await this.notifications.notify(
      messages.flatMap((m) =>
        admins.map((userId) => ({
          organisationId: org,
          userId,
          kind: 'backup' as const,
          title: m.title,
          body: m.body,
        })),
      ),
    );
  }
}
