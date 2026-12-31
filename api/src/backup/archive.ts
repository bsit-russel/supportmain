import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { Client } from 'pg';
import { currentVersion } from '../updates/version';
import type { BackupEnv } from './env';
import { decryptStream, encryptStream } from './format';
import { ownLikeFolder } from './targets';

export interface Manifest {
  format: 1;
  version: string;
  createdAt: string;
  /** When the newest database migration it had was made: how old or new its schema is. */
  latestMigration: number;
  /** The key that reads the passwords inside the database, so another server can re-encrypt them. */
  secretKey: string;
  vapidPublicKey: string;
}

const PG_DUMP = () => process.env.PG_DUMP ?? 'pg_dump';

/** A connection for the pg tools with the password out of the process list. */
export function pgConnection(url: string): { url: string; env: NodeJS.ProcessEnv } {
  const parsed = new URL(url);
  const password = decodeURIComponent(parsed.password);
  parsed.password = '';
  return { url: parsed.toString(), env: { ...process.env, PGPASSWORD: password } };
}

async function latestMigration(adminUrl: string): Promise<number> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    // Not the number of rows: a database that has been through development can hold extra ones.
    const { rows } = await client.query<{ newest: string }>(
      'SELECT max(created_at) AS newest FROM drizzle.__drizzle_migrations',
    );
    return Number(rows[0]!.newest);
  } finally {
    await client.end();
  }
}

/** Runs a program, handing its output (or input) to a stream, and fails if it fails. */
function finished(
  child: ReturnType<typeof spawn>,
  name: string,
  allowed: number[] = [0],
): Promise<void> {
  let errors = '';
  child.stderr?.on('data', (d: Buffer) => (errors = (errors + d.toString()).slice(-2000)));
  return new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`${name} could not be started: ${e.message}`)));
    child.on('close', (code) =>
      code !== null && allowed.includes(code)
        ? resolve()
        : reject(new Error(`${name} failed: ${errors.trim() || `exit ${code}`}`)),
    );
  });
}

/**
 * Makes one encrypted backup file: the database, the attachments and what is needed to read
 * the saved passwords. It is written under a temporary name, read back once to prove it
 * opens, and only then given its real name.
 */
export async function createBackup(
  env: BackupEnv,
  passphrase: string,
  name: string,
): Promise<number> {
  await mkdir(env.backupDir, { recursive: true });
  const staging = await mkdtemp(join(env.backupDir, '.staging-'));
  const partial = join(env.backupDir, `${name}.partial`);
  try {
    const manifest: Manifest = {
      format: 1,
      version: currentVersion(),
      createdAt: new Date().toISOString(),
      latestMigration: await latestMigration(env.adminUrl),
      secretKey: env.secretKey.toString('base64'),
      vapidPublicKey: env.vapidPublicKey,
    };
    await writeFile(join(staging, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });

    // The database first: a file added while we work is then only an unused extra.
    const source = pgConnection(env.adminUrl);
    const dump = spawn(PG_DUMP(), ['--format=custom', `--dbname=${source.url}`], {
      env: source.env,
    });
    const dumped = finished(dump, 'pg_dump');
    await Promise.all([
      pipeline(dump.stdout!, createWriteStream(join(staging, 'database.dump'), { mode: 0o600 })),
      dumped,
    ]);

    await mkdir(env.filesDir, { recursive: true });
    const tar = spawn('tar', [
      '--create',
      '--file=-',
      // Attachments go under files/ in the archive; hidden folders are restore leftovers.
      '--transform=s,^\\./,files/,',
      '--exclude=./.*',
      '-C',
      staging,
      'manifest.json',
      'database.dump',
      '-C',
      env.filesDir,
      '.',
    ]);
    // Exit 1 means a file changed while it was read, which is fine for attachments.
    const packed = finished(tar, 'tar', [0, 1]);
    await Promise.all([
      pipeline(
        tar.stdout!,
        createGzip({ level: 6 }),
        await encryptStream(passphrase),
        createWriteStream(partial, { mode: 0o600 }),
      ),
      packed,
    ]);

    await verifyBackup(partial, passphrase);
    await rename(partial, join(env.backupDir, name));
    await ownLikeFolder(env.backupDir, name);
    return (await stat(join(env.backupDir, name))).size;
  } finally {
    await rm(partial, { force: true });
    await rm(staging, { recursive: true, force: true });
  }
}

/** Reads the whole file, so a wrong password or a damaged file is found now. */
export async function verifyBackup(path: string, passphrase: string): Promise<void> {
  await pipeline(
    createReadStream(path),
    decryptStream(passphrase),
    createGunzip(),
    new Writable({ write: (_chunk, _encoding, done) => done() }),
  );
}

/**
 * A backup holds only folders and plain files. Anything else (a link could point outside the
 * folder it is unpacked into, and the restore runs as root) means the file was not made by us.
 */
async function checkEntries(path: string, passphrase: string): Promise<void> {
  const tar = spawn('tar', ['--list', '--verbose', '--ignore-zeros', '--file=-']);
  let rest = '';
  let odd = false;
  const look = (line: string) => {
    if (line && !line.startsWith('-') && !line.startsWith('d')) odd = true;
  };
  tar.stdout!.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk.toString()).split('\n');
    rest = lines.pop()!.slice(0, 1);
    lines.forEach(look);
  });
  const [fed, ended] = await Promise.allSettled([
    pipeline(createReadStream(path), decryptStream(passphrase), createGunzip(), tar.stdin!),
    finished(tar, 'tar'),
  ]);
  if (fed.status === 'rejected') throw fed.reason;
  if (ended.status === 'rejected') throw ended.reason;
  look(rest);
  if (odd) throw new Error('This backup holds links or special files, so it was not unpacked.');
}

/** Unpacks a backup into a folder. Nothing on the server has been changed when this fails. */
export async function extractBackup(
  path: string,
  passphrase: string,
  into: string,
): Promise<Manifest> {
  await mkdir(into, { recursive: true });
  await checkEntries(path, passphrase);
  // Read to the very end: tar otherwise stops at its own end mark and hangs up on the rest.
  const tar = spawn('tar', [
    '--extract',
    '--ignore-zeros',
    '--file=-',
    '--no-same-owner',
    '-C',
    into,
  ]);
  const unpacked = finished(tar, 'tar');
  // Watch both, so a wrong password is reported as that and not as a tar error.
  const [fed, ended] = await Promise.allSettled([
    pipeline(createReadStream(path), decryptStream(passphrase), createGunzip(), tar.stdin!),
    unpacked,
  ]);
  if (fed.status === 'rejected') throw fed.reason;
  if (ended.status === 'rejected') throw ended.reason;
  const manifest = JSON.parse(await readFile(join(into, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.format !== 1) throw new Error('This backup was made by a newer SupportMain.');
  return manifest;
}
