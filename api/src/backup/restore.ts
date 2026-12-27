import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Client, type PoolClient } from 'pg';
import { recordAudit } from '../audit/audit';
import { decryptSecret, encryptSecret } from '../auth/mfa';
import { APP_ROLE, MIGRATIONS_FOLDER, runMigrations } from '../db/migrate';
import { createBackup, extractBackup, pgConnection, type Manifest } from './archive';
import type { BackupEnv } from './env';
import { fileName, safetyFileName, safetyFilesToDelete } from './schedule';

const PG_RESTORE = () => process.env.PG_RESTORE ?? 'pg_restore';

/** Every column that holds something encrypted with MFA_ENCRYPTION_KEY. Add new ones here. */
export const ENCRYPTED_COLUMNS: Record<string, string[]> = {
  users: ['totp_secret'],
  microsoft_settings: ['client_secret_enc'],
  google_settings: ['client_secret_enc', 'refresh_token_enc', 'pending_verifier_enc'],
  site_settings: ['dns_token_enc', 'cert_key_enc'],
  backup_settings: ['passphrase_enc', 'smb_password_enc'],
};

export interface RestoreOptions {
  /** Leave email switched off, when the old server may still be reading the mailbox. */
  mailOff?: boolean;
  step?: (text: string) => void | Promise<void>;
  /** Who asked, from the screen. Left out when restoring from the server itself. */
  run?: { id: string; requestedBy: string | null };
}

export interface Restored extends Manifest {
  /** Saved passwords that could not be read and have to be typed in again. */
  unreadable: number;
}

/**
 * Written just before the live data is touched. While it exists a restore is half done, and
 * finishRestore() carries it on: after a crash, a stop or an error it is never left between.
 */
interface Journal {
  live: string;
  restored: string;
  runId: string;
  message: string;
  phase: 'database' | 'old-files' | 'new-files';
}

const JOURNAL = '.restore-journal.json';
/** Seen by scripts/updater.sh, so an update never starts in the middle of a restore. */
export const RUNNING_MARKER = '.restore-running';

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

function urlFor(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Runs pg_restore with the dump on its input. */
async function pgRestore(args: string[], dump: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(PG_RESTORE(), args, { env: env ?? process.env });
  let out = '';
  let errors = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (errors = (errors + d.toString()).slice(-2000)));
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`pg_restore could not be started: ${e.message}`)));
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`pg_restore failed: ${errors.trim()}`)),
    );
  });
  // pg_restore may stop reading early (--list); that is not a failure.
  const fed = pipeline(createReadStream(dump), child.stdin).catch(() => undefined);
  await Promise.all([done, fed]);
  return out;
}

async function loadDatabase(dump: string, url: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sm-restore-'));
  try {
    // Default privileges name the old server's database user, which may not exist here.
    const list = (await pgRestore(['--list'], dump))
      .split('\n')
      .filter((line) => !line.includes(' DEFAULT ACL '))
      .join('\n');
    const listFile = join(dir, 'list');
    await writeFile(listFile, list);
    const target = pgConnection(url);
    await pgRestore(
      ['--exit-on-error', '--no-owner', `--use-list=${listFile}`, `--dbname=${target.url}`],
      dump,
      target.env,
    );
    await withClient(url, (client) =>
      client.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE}`,
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function newestKnownMigration(): Promise<number> {
  const journal = JSON.parse(
    await readFile(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: { when: number }[] };
  return Math.max(...journal.entries.map((e) => e.when));
}

/** What has to be true of a restored database before it takes over. */
async function tidy(
  url: string,
  env: BackupEnv,
  manifest: Manifest,
  current: Record<string, unknown> | null,
  options: RestoreOptions,
  run: { id: string; requestedBy: string | null; file: string },
): Promise<number> {
  const oldKey = Buffer.from(manifest.secretKey, 'base64');
  let unreadable = 0;
  await withClient(url, async (db) => {
    await db.query('BEGIN');
    if (!oldKey.equals(env.secretKey)) {
      for (const [table, columns] of Object.entries(ENCRYPTED_COLUMNS)) {
        for (const column of columns) {
          const { rows } = await db.query<{ value: string }>(
            `SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`,
          );
          // Each is found again by its old value, which is unique (it has a random part).
          for (const { value } of rows) {
            let fresh: string;
            try {
              fresh = encryptSecret(decryptSecret(value, oldKey), env.secretKey);
            } catch {
              // Already unreadable before the backup: it must not block everything else.
              unreadable++;
              continue;
            }
            await db.query(`UPDATE ${table} SET ${column} = $1 WHERE ${column} = $2`, [
              fresh,
              value,
            ]);
          }
        }
      }
    }
    // Everyone signs in again: an old session, one-time link or unpaired computer must not
    // come back to life.
    await db.query('DELETE FROM sessions');
    await db.query('DELETE FROM password_reset_tokens');
    await db.query('DELETE FROM desktop_pair_codes');
    await db.query('UPDATE desktop_devices SET revoked_at = now() WHERE revoked_at IS NULL');
    // Mail that was waiting when the backup was made has very likely been sent since.
    await db.query(
      `UPDATE mail_outbox SET failed_at = now(), last_error = 'Not sent: restored from a backup'
       WHERE sent_at IS NULL AND failed_at IS NULL`,
    );
    await db.query('DELETE FROM pgboss.job');
    if (manifest.vapidPublicKey !== env.vapidPublicKey) {
      await db.query('DELETE FROM push_subscriptions');
    }
    if (options.mailOff) await db.query('UPDATE mail_settings SET enabled = false');
    await db.query(
      `UPDATE backup_runs SET state = 'failed', finished_at = now(), notified_at = now(),
         passphrase_enc = NULL, message = 'Replaced by a restore'
       WHERE state IN ('requested', 'running')`,
    );
    const { rows } = await db.query<{ id: string }>('SELECT id FROM organisations LIMIT 1');
    const organisation = rows[0]!.id;
    // Today's backup settings (and password) stay in force, if this server has any.
    if (current) {
      const columns = Object.keys(current).filter((c) => c !== 'organisation_id');
      await db.query(
        `INSERT INTO backup_settings (organisation_id, ${columns.join(', ')})
         VALUES ($1, ${columns.map((_, i) => `$${i + 2}`).join(', ')})
         ON CONFLICT (organisation_id) DO UPDATE SET
           ${columns.map((c) => `${c} = excluded.${c}`).join(', ')}`,
        [organisation, ...columns.map((c) => current[c])],
      );
    }
    // The record of this restore goes into the database that takes over.
    const who = await db.query<{ id: string }>('SELECT id FROM users WHERE id = $1', [
      run.requestedBy,
    ]);
    const actor = who.rows[0]?.id ?? null;
    await db.query(
      `INSERT INTO backup_runs (id, organisation_id, kind, state, step, file_name, requested_by)
       VALUES ($1, $2, 'restore', 'running', 'Switching to the restored data', $3, $4)
       ON CONFLICT (id) DO UPDATE SET state = 'running', finished_at = NULL, message = '',
         step = excluded.step`,
      [run.id, organisation, run.file, actor],
    );
    await recordAudit(db as unknown as PoolClient, organisation, {
      action: 'backup.restored',
      actorUserId: actor,
      details: { file: run.file, from: options.run ? 'screen' : 'server' },
    });
    await db.query('COMMIT');
  });
  return unreadable;
}

async function readJournal(env: BackupEnv): Promise<Journal | null> {
  try {
    return JSON.parse(await readFile(join(env.filesDir, JOURNAL), 'utf8')) as Journal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJournal(env: BackupEnv, journal: Journal): Promise<void> {
  const path = join(env.filesDir, JOURNAL);
  await writeFile(`${path}.new`, JSON.stringify(journal), { mode: 0o600 });
  await rename(`${path}.new`, path);
}

/**
 * Puts the restored database in the live one's place, keeping the old one, closed, beside it.
 * Safe to run again after being stopped part-way.
 */
async function swapDatabase(env: BackupEnv, live: string, restored: string): Promise<void> {
  const previous = `${live}_before_restore`;
  await withClient(urlFor(env.adminUrl, 'postgres'), async (db) => {
    const has = async (name: string) =>
      (await db.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount! > 0;
    if (!(await has(restored))) {
      if (await has(live)) return; // Already done.
      throw new Error('The restored database has gone missing.');
    }
    if (await has(live)) {
      await db.query(`DROP DATABASE IF EXISTS "${previous}" WITH (FORCE)`);
      await db.query(`ALTER DATABASE "${live}" ALLOW_CONNECTIONS false`);
      try {
        await db.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [live],
        );
        await db.query(`ALTER DATABASE "${live}" RENAME TO "${previous}"`);
      } catch (error) {
        await db.query(`ALTER DATABASE "${live}" ALLOW_CONNECTIONS true`);
        throw error;
      }
    }
    try {
      await db.query(`ALTER DATABASE "${restored}" RENAME TO "${live}"`);
    } catch (error) {
      if (await has(previous)) {
        await db.query(`ALTER DATABASE "${previous}" RENAME TO "${live}"`);
        await db.query(`ALTER DATABASE "${live}" ALLOW_CONNECTIONS true`);
      }
      throw error;
    }
  });
}

async function own(path: string, uid: number): Promise<void> {
  if (process.getuid?.() !== 0) return;
  await chown(path, uid, uid);
  if ((await lstat(path)).isDirectory()) {
    for (const name of await readdir(path)) await own(join(path, name), uid);
  }
}

/**
 * Carries a half-done restore to its end. Returns the run it belonged to, or null when there
 * is nothing to do. The old database and attachments are kept until the next restore.
 */
export async function finishRestore(env: BackupEnv): Promise<string | null> {
  const journal = await readJournal(env);
  if (!journal) return null;
  const previous = join(env.filesDir, '.before-restore');
  const staging = join(env.filesDir, '.restoring');
  if (journal.phase === 'database') {
    try {
      await swapDatabase(env, journal.live, journal.restored);
    } catch (error) {
      // Nothing has been changed yet if the live database is still in its place.
      const untouched = await withClient(env.adminUrl, async () => true).catch(() => false);
      if (untouched) await rm(join(env.filesDir, JOURNAL), { force: true });
      throw error;
    }
    journal.phase = 'old-files';
    await writeJournal(env, journal);
  }
  await mkdir(previous, { recursive: true });
  if (journal.phase === 'old-files') {
    for (const name of await readdir(env.filesDir)) {
      if (name.startsWith('.')) continue;
      const to = join(previous, name);
      const aside = (await exists(to)) ? `${to}.${Date.now()}` : to;
      await rename(join(env.filesDir, name), aside);
    }
    journal.phase = 'new-files';
    await writeJournal(env, journal);
  }
  const from = join(staging, 'files');
  for (const name of await readdir(from).catch(() => [] as string[])) {
    const to = join(env.filesDir, name);
    // Something saved while we were busy is set aside, not lost.
    if (await exists(to)) await rename(to, join(previous, `${name}.during-restore-${Date.now()}`));
    await rename(join(from, name), to);
  }
  await withClient(env.adminUrl, (db) =>
    db.query(
      `UPDATE backup_runs SET state = 'succeeded', step = '', message = $2, finished_at = now(),
         notified_at = NULL, passphrase_enc = NULL WHERE id = $1`,
      [journal.runId, journal.message],
    ),
  );
  await rm(staging, { recursive: true, force: true });
  await rm(join(env.filesDir, JOURNAL), { force: true });
  await rm(join(env.backupDir, RUNNING_MARKER), { force: true });
  return journal.runId;
}

/** Removes what a restore that never reached the live data left behind (it holds keys). */
export async function clearAbandonedRestore(env: BackupEnv): Promise<void> {
  if (await readJournal(env)) return;
  await rm(join(env.filesDir, '.restoring'), { recursive: true, force: true });
  await rm(join(env.backupDir, RUNNING_MARKER), { force: true });
  const restored = `${new URL(env.adminUrl).pathname.slice(1)}_restoring`;
  await withClient(urlFor(env.adminUrl, 'postgres'), (db) =>
    db.query(`DROP DATABASE IF EXISTS "${restored}" WITH (FORCE)`),
  ).catch(() => undefined);
}

/** A copy of what is about to be replaced, kept apart from the nightly ones. */
async function safetyBackup(env: BackupEnv, current: Record<string, unknown>): Promise<void> {
  const passphrase = decryptSecret(current.passphrase_enc as string, env.secretKey);
  const organisation = current.organisation_id as string;
  const name = safetyFileName(fileName(organisation, new Date(), env.timeZone));
  await createBackup(env, passphrase, name);
  for (const old of safetyFilesToDelete(await readdir(env.backupDir), organisation)) {
    await rm(join(env.backupDir, old), { force: true });
  }
}

/**
 * Restores a backup file over this install. Everything is unpacked, loaded into a second
 * database and checked first; the live data is only touched by the final swap. Works when the
 * live database is broken or missing, and on a new server.
 */
export async function restoreBackup(
  env: BackupEnv,
  path: string,
  passphrase: string,
  options: RestoreOptions = {},
): Promise<Restored> {
  const step = options.step ?? (() => undefined);
  const live = new URL(env.adminUrl).pathname.slice(1);
  const restored = `${live}_restoring`;
  await mkdir(env.filesDir, { recursive: true });
  await mkdir(env.backupDir, { recursive: true });
  // One cut short earlier is completed first.
  await finishRestore(env);
  // On the attachments' own volume, so putting them in place is only a rename.
  const staging = join(env.filesDir, '.restoring');
  await rm(staging, { recursive: true, force: true });
  let swapping = false;
  try {
    await writeFile(join(env.backupDir, RUNNING_MARKER), new Date().toISOString());
    await step('Opening the backup');
    const manifest = await extractBackup(path, passphrase, staging);
    if (manifest.latestMigration > (await newestKnownMigration())) {
      throw new Error(
        `This backup is from SupportMain ${manifest.version}, which is newer than this one. Update first.`,
      );
    }

    await step('Loading the database');
    // None when the live database can't be read: that is a reason to restore, not to stop.
    const current = await withClient(env.adminUrl, async (db) => {
      const { rows } = await db.query(
        'SELECT * FROM backup_settings WHERE passphrase_enc IS NOT NULL LIMIT 1',
      );
      return (rows[0] as Record<string, unknown> | undefined) ?? null;
    }).catch(() => null);
    await withClient(urlFor(env.adminUrl, 'postgres'), async (db) => {
      // A new server has no app user yet, and the dump's permissions name it.
      const role = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE]);
      if (!role.rowCount) {
        await db.query(
          `CREATE ROLE ${APP_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
        );
      }
      await db.query(`DROP DATABASE IF EXISTS "${restored}" WITH (FORCE)`);
      await db.query(`CREATE DATABASE "${restored}" TEMPLATE template0`);
    });
    const restoredUrl = urlFor(env.adminUrl, restored);
    await loadDatabase(join(staging, 'database.dump'), restoredUrl);
    // Brings an older backup up to this version.
    await runMigrations(restoredUrl, env.appPassword);
    const runId = options.run?.id ?? randomUUID();
    const unreadable = await tidy(restoredUrl, env, manifest, current, options, {
      id: runId,
      requestedBy: options.run?.requestedBy ?? null,
      file: basename(path).startsWith('.staging-') ? 'second copy' : basename(path),
    });

    if (current) {
      await step('Saving a copy of what is there now');
      try {
        await safetyBackup(env, current);
      } catch (error) {
        console.warn('No safety copy could be made:', (error as Error).message);
      }
    }

    // Done before anything moves, so a failure here changes nothing.
    if (env.filesOwner !== null && (await exists(join(staging, 'files')))) {
      await own(join(staging, 'files'), env.filesOwner);
    }
    await step('Switching to the restored data');
    await rm(join(env.filesDir, '.before-restore'), { recursive: true, force: true });
    const made = new Date(manifest.createdAt).toISOString().slice(0, 16).replace('T', ' ');
    await writeJournal(env, {
      live,
      restored,
      runId,
      phase: 'database',
      message:
        `Restored the backup of ${made} UTC.` +
        (unreadable ? ` ${unreadable} saved passwords could not be read: type them in again.` : ''),
    });
    swapping = true;
    await finishRestore(env);
    return { ...manifest, unreadable };
  } finally {
    // A half-done swap keeps what it needs to be finished.
    if (!swapping || !(await readJournal(env))) await clearAbandonedRestore(env);
  }
}
