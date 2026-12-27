import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Client } from 'pg';
import { decryptSecret } from '../auth/mfa';
import { createBackup } from './archive';
import { DOWNLOAD_MINUTES, DOWNLOAD_NAME } from './downloads';
import { backupEnv, type BackupEnv } from './env';
import { clearAbandonedRestore, finishRestore, restoreBackup } from './restore';
import { backupDue, fileName, filesToDelete, localParts, FILE_PATTERN } from './schedule';
import { FolderTarget, SmbTarget, type BackupTarget } from './targets';

/**
 * The backup service: its own container, the only one that may read the whole database. The
 * web asks for work by adding a row to backup_runs; this does it and records how it went,
 * and starts the nightly backup itself. Start it with: node dist/backup/runner.js
 */

export interface SettingsRow {
  organisation_id: string;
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
  last_scheduled_on: string | null;
}

interface RunRow {
  id: string;
  organisation_id: string;
  kind: 'backup' | 'restore' | 'test' | 'download';
  file_name: string | null;
  location: string | null;
  passphrase_enc: string | null;
  requested_by: string | null;
  mail_off: boolean;
}

/** The second place copies go, if one is set. */
export function remoteTarget(env: BackupEnv, s: SettingsRow): BackupTarget | null {
  if (s.target_type === 'path') return new FolderTarget(s.target_path ?? '', env.mountRoot);
  if (s.target_type === 'smb') {
    return new SmbTarget({
      host: s.smb_host ?? '',
      share: s.smb_share ?? '',
      folder: s.smb_folder ?? '',
      user: s.smb_user ?? '',
      password: s.smb_password_enc ? decryptSecret(s.smb_password_enc, env.secretKey) : '',
    });
  }
  return null;
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class BackupRunner {
  /** While true, a stop signal waits: a restore is never cut off part-way. */
  restoring = false;
  stopping = false;

  constructor(private readonly env: BackupEnv) {}

  /** A short connection each time: a restore renames the database, which ends any other. */
  private async db<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ connectionString: this.env.adminUrl });
    client.on('error', () => undefined);
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  }

  /** The install's one organisation; backups cover the whole server, so there must be only one. */
  private async settings(): Promise<SettingsRow | null> {
    return this.db(async (c) => {
      const { rows } = await c.query<SettingsRow>(
        `SELECT s.*, s.run_at::text AS run_at, s.last_scheduled_on::text AS last_scheduled_on
         FROM backup_settings s WHERE s.organisation_id = app_default_organisation_id()`,
      );
      return rows[0] ?? null;
    });
  }

  private update(id: string, values: Record<string, unknown>): Promise<unknown> {
    const columns = Object.keys(values);
    return this.db((c) =>
      c.query(
        `UPDATE backup_runs SET ${columns.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
        [id, ...columns.map((k) => values[k])],
      ),
    );
  }

  /** After a restart: finish a restore that was switching over; anything else has failed. */
  async recover(): Promise<void> {
    await finishRestore(this.env);
    await clearAbandonedRestore(this.env);
    await this.db((c) =>
      c.query(
        `UPDATE backup_runs SET state = 'failed', finished_at = now(), passphrase_enc = NULL,
           message = 'Interrupted: the backup service was restarted.' WHERE state = 'running'`,
      ),
    );
    await this.clearDownloads().catch(() => undefined);
    await mkdir(this.env.backupDir, { recursive: true });
    for (const name of await readdir(this.env.backupDir)) {
      if (name.startsWith('.staging-') || name.endsWith('.partial')) {
        await rm(join(this.env.backupDir, name), { recursive: true, force: true });
      }
    }
  }

  /** One look: start the nightly backup if it is due, then do whatever has been asked. */
  async tick(now = new Date()): Promise<void> {
    // Nothing else happens on a half-restored server.
    await finishRestore(this.env);
    await this.clearDownloads(now).catch((error) =>
      console.error('Could not clear old downloads:', text(error)),
    );
    const settings = await this.settings();
    if (
      settings?.enabled &&
      settings.passphrase_enc &&
      backupDue(now, this.env.timeZone, settings.run_at, settings.last_scheduled_on)
    ) {
      await this.db(async (c) => {
        await c.query(
          'UPDATE backup_settings SET last_scheduled_on = $2 WHERE organisation_id = $1',
          [settings.organisation_id, localParts(now, this.env.timeZone).date],
        );
        await c.query(
          `INSERT INTO backup_runs (organisation_id, kind, trigger) VALUES ($1, 'backup', 'schedule')`,
          [settings.organisation_id],
        );
      });
    }
    while (!this.stopping) {
      const run = await this.db(async (c) => {
        const { rows } = await c.query<RunRow>(
          `UPDATE backup_runs SET state = 'running' WHERE id = (
             SELECT id FROM backup_runs WHERE state = 'requested' ORDER BY requested_at LIMIT 1)
           RETURNING *`,
        );
        return rows[0] ?? null;
      });
      if (!run) return;
      await this.perform(run, now);
    }
  }

  private async perform(run: RunRow, now: Date): Promise<void> {
    try {
      const settings = await this.settings();
      if (run.kind === 'backup') await this.backup(run, settings, now);
      else if (run.kind === 'test') await this.test(run, settings);
      else if (run.kind === 'download') await this.download(run, settings);
      else if (run.kind === 'restore') await this.restore(run, settings);
    } catch (error) {
      await this.update(run.id, {
        state: 'failed',
        message: text(error),
        finished_at: new Date(),
        passphrase_enc: null,
      });
    }
    await this.scan().catch((error) => console.error('Could not list the backups:', text(error)));
  }

  private async test(run: RunRow, settings: SettingsRow | null): Promise<void> {
    const target = settings && remoteTarget(this.env, settings);
    if (!target) throw new Error('No second place for backups is set up.');
    await target.test();
    await this.update(run.id, {
      state: 'succeeded',
      message: 'The connection works: a test file was written and removed.',
      finished_at: new Date(),
    });
  }

  private async backup(run: RunRow, settings: SettingsRow | null, now: Date): Promise<void> {
    if (!settings?.passphrase_enc) throw new Error('Set a backup password first.');
    const passphrase = decryptSecret(settings.passphrase_enc, this.env.secretKey);
    let at = now;
    let name = fileName(settings.organisation_id, at, this.env.timeZone);
    // Two backups in the same second must not share a name.
    while (await stat(join(this.env.backupDir, name)).catch(() => null)) {
      at = new Date(at.getTime() + 1000);
      name = fileName(settings.organisation_id, at, this.env.timeZone);
    }
    await this.update(run.id, { step: 'Backing up the database and attachments' });
    const size = await createBackup(this.env, passphrase, name);
    const local = new FolderTarget(this.env.backupDir);
    await this.update(run.id, { file_name: name, size_bytes: size });

    let copyState = 'none';
    let copyMessage = '';
    if (settings.target_type !== 'none') {
      await this.update(run.id, { step: 'Copying to the second place' });
      try {
        const remote = remoteTarget(this.env, settings)!;
        await remote.put(join(this.env.backupDir, name), name);
        copyState = 'copied';
        await this.prune(remote, settings);
        if (settings.target_type === 'path' && (await this.sameDisk(settings.target_path!))) {
          copyMessage =
            'The second folder is on the same disk as the server, so it will not survive that disk failing. Is the drive or share mounted?';
        }
      } catch (error) {
        copyState = 'failed';
        copyMessage = text(error);
      }
    }
    await this.prune(local, settings);
    await this.update(run.id, {
      // A backup that did not reach the second place is a failure the admins must hear of.
      state: copyState === 'failed' ? 'failed' : 'succeeded',
      step: '',
      message:
        copyState === 'failed'
          ? `The backup was saved on the server, but the second copy failed: ${copyMessage}`
          : '',
      copy_state: copyState,
      copy_message: copyMessage,
      finished_at: new Date(),
    });
  }

  /**
   * Puts a copy of one backup, still encrypted, where the web side can send it from. The web
   * side owns that folder and this service runs as root, so nothing there is opened, changed
   * or given away by name: a link planted in it must lead nowhere.
   */
  private async download(run: RunRow, settings: SettingsRow | null): Promise<void> {
    const name = run.file_name ?? '';
    if (!FILE_PATTERN.test(name)) throw new Error('Choose a backup.');
    const path = join(this.env.downloadsDir, run.id);
    await this.update(run.id, { step: 'Preparing the download' });
    await mkdir(this.env.downloadsDir, { recursive: true, mode: 0o700 });
    // One waiting copy at a time, so repeated asking can't fill the disk.
    await this.clearDownloads();
    let fetched: string | null = null;
    try {
      let source = join(this.env.backupDir, name);
      if (run.location === 'remote') {
        const remote = settings && remoteTarget(this.env, settings);
        if (!remote) throw new Error('The second place for backups is not set up any more.');
        fetched = join(this.env.backupDir, `.staging-${randomUUID()}`);
        await remote.get(name, fetched);
        source = fetched;
      }
      const from = await open(source, 'r');
      try {
        const { size } = await from.stat();
        const disk = await statfs(this.env.downloadsDir);
        if (size > disk.bavail * disk.bsize * 0.8) {
          throw new Error('There is not enough free disk space to prepare this download.');
        }
        // "wx" refuses anything already there, a link included.
        const to = await open(path, 'wx', 0o600);
        try {
          // The web side runs as another user: it must be able to read it.
          if (this.env.filesOwner !== null) {
            await to.chown(this.env.filesOwner, this.env.filesOwner);
          }
          await pipeline(from.createReadStream(), to.createWriteStream());
        } finally {
          await to.close();
        }
      } finally {
        await from.close();
      }
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    } finally {
      if (fetched) await rm(fetched, { force: true });
    }
    await this.update(run.id, { state: 'succeeded', step: '', finished_at: new Date() });
  }

  /** Removes prepared downloads: all of them, or with a time, those nobody fetched in time. */
  private async clearDownloads(now?: Date): Promise<void> {
    const names = await readdir(this.env.downloadsDir).catch(() => [] as string[]);
    for (const name of names.filter((n) => DOWNLOAD_NAME.test(n))) {
      const path = join(this.env.downloadsDir, name);
      // The web side removes a file as it sends it, so it may be gone by now.
      const found = await lstat(path).catch(() => null);
      if (!found) continue;
      if (!now || now.getTime() - found.mtimeMs > DOWNLOAD_MINUTES * 60_000) {
        await rm(path, { force: true });
      }
    }
  }

  private async sameDisk(path: string): Promise<boolean> {
    const [a, b] = await Promise.all([stat(path), stat(this.env.backupDir)]);
    return a.dev === b.dev;
  }

  private async prune(target: BackupTarget, s: SettingsRow): Promise<void> {
    const names = (await target.list()).map((f) => f.name);
    for (const name of filesToDelete(names, s.organisation_id, s.keep_daily, s.keep_weekly)) {
      await target.remove(name);
    }
  }

  private async restore(run: RunRow, settings: SettingsRow | null): Promise<void> {
    const name = run.file_name ?? '';
    if (!FILE_PATTERN.test(name) || !run.passphrase_enc) throw new Error('Choose a backup.');
    const passphrase = decryptSecret(run.passphrase_enc, this.env.secretKey);
    let path = join(this.env.backupDir, name);
    let fetched: string | null = null;
    try {
      if (run.location === 'remote') {
        const remote = settings && remoteTarget(this.env, settings);
        if (!remote) throw new Error('The second place for backups is not set up any more.');
        await this.update(run.id, { step: 'Fetching the backup' });
        fetched = join(this.env.backupDir, `.staging-${randomUUID()}`);
        await remote.get(name, fetched);
        path = fetched;
      }
      this.restoring = true;
      await restoreBackup(this.env, path, passphrase, {
        mailOff: run.mail_off,
        run: { id: run.id, requestedBy: run.requested_by },
        step: (step) => this.update(run.id, { step }).then(() => undefined),
      });
    } finally {
      this.restoring = false;
      if (fetched) await rm(fetched, { force: true });
    }
  }

  /** Records which backup files exist, for the screen. */
  async scan(): Promise<void> {
    const settings = await this.settings();
    if (!settings) return;
    const places: [string, BackupTarget | null][] = [
      ['local', new FolderTarget(this.env.backupDir)],
      ['remote', remoteTarget(this.env, settings)],
    ];
    for (const [location, target] of places) {
      let files;
      try {
        files = target ? await target.list() : [];
      } catch {
        continue; // Unreachable: keep what was last seen.
      }
      await this.db(async (c) => {
        await c.query('BEGIN');
        await c.query('DELETE FROM backup_files WHERE organisation_id = $1 AND location = $2', [
          settings.organisation_id,
          location,
        ]);
        for (const file of files) {
          await c.query(
            'INSERT INTO backup_files (organisation_id, location, name, size_bytes) VALUES ($1, $2, $3, $4)',
            [settings.organisation_id, location, file.name, file.size],
          );
        }
        await c.query('COMMIT');
      });
    }
  }
}

async function main(): Promise<void> {
  const runner = new BackupRunner(backupEnv());
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      runner.stopping = true;
      if (!runner.restoring) process.exit(0);
    });
  }
  // The database may still be starting, or not be migrated yet on a new install.
  while (!runner.stopping) {
    try {
      await runner.recover();
      break;
    } catch (error) {
      console.error('Backup service is waiting:', text(error));
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
  await runner.scan().catch(() => undefined);
  console.log('Backup service started.');
  let looks = 0;
  while (!runner.stopping) {
    try {
      await runner.tick();
      // Files copied in or removed by hand show up within ten minutes.
      if (++looks % 120 === 0) await runner.scan();
    } catch (error) {
      console.error('Backup service:', text(error));
    }
    if (!runner.stopping) await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  process.exit(0);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error('Backup service failed to start:', error);
    process.exit(1);
  });
}
