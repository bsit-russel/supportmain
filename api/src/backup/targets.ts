import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chown,
  copyFile,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { FILE_PATTERN } from './schedule';

const run = promisify(execFile);

export interface BackupFile {
  name: string;
  size: number;
}

/** Somewhere backup files are kept. */
export interface BackupTarget {
  list(): Promise<BackupFile[]>;
  put(localPath: string, name: string): Promise<void>;
  get(name: string, localPath: string): Promise<void>;
  remove(name: string): Promise<void>;
  /** Writes and removes a small file, to prove the target can be used. */
  test(): Promise<void>;
}

export interface SmbSettings {
  host: string;
  share: string;
  folder: string;
  user: string;
  password: string;
}

// smbclient reads its commands as text, split on ";", so names are held to a safe set.
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^[0-9A-Fa-f:]{2,45}$/;
const SHARE = /^[^\\/:*?"<>|;\p{Cc}]{1,80}$/u;
const SEGMENT = /^[^\\/:*?"<>|;\p{Cc}]{1,100}$/u;
const ONE_LINE = /^[^\p{Cc}]*$/u;

/** What is wrong with these SMB details, or null. */
export function smbProblem(
  s: Omit<SmbSettings, 'password'> & { password?: string },
): string | null {
  if (!HOST.test(s.host))
    return 'Type the NAS address as an IP address or a name, without slashes.';
  if (!SHARE.test(s.share)) return 'Type the share name only, without slashes.';
  const segments = s.folder.split(/[\\/]+/).filter(Boolean);
  if (segments.some((p) => p === '..' || p === '.' || !SEGMENT.test(p))) {
    return 'The folder inside the share has characters that are not allowed.';
  }
  if (!ONE_LINE.test(s.user) || s.user.length > 200) return 'The user name is not valid.';
  if (s.password !== undefined && (!ONE_LINE.test(s.password) || s.password.length > 200)) {
    return 'The password is not valid.';
  }
  return null;
}

export class SmbTarget implements BackupTarget {
  constructor(
    private readonly settings: SmbSettings,
    private readonly binary = process.env.SMBCLIENT ?? 'smbclient',
  ) {
    const problem = smbProblem(settings);
    if (problem) throw new Error(problem);
  }

  /** Runs smbclient commands. The password goes in a private file, never on the command line. */
  private async command(commands: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'sm-smb-'));
    try {
      // "DOMAIN\user" is how Windows names a domain account.
      const [domain, user] = this.settings.user.includes('\\')
        ? this.settings.user.split('\\', 2)
        : [null, this.settings.user];
      const auth = join(dir, 'auth');
      await writeFile(
        auth,
        `username = ${user}\npassword = ${this.settings.password}\n${domain ? `domain = ${domain}\n` : ''}`,
        { mode: 0o600 },
      );
      const folder = this.settings.folder
        .split(/[\\/]+/)
        .filter(Boolean)
        .join('/');
      const args = [
        `//${this.settings.host}/${this.settings.share}`,
        '-A',
        auth,
        '--option=client min protocol=SMB2',
        ...(folder ? ['-D', folder] : []),
        '-c',
        commands,
      ];
      const options = { timeout: 2 * 3600_000, maxBuffer: 8e6 };
      const { stdout, stderr } = await run(this.binary, args, options);
      // smbclient can exit 0 after a failed transfer (a full share does this).
      if (/cli_push returned|NT_STATUS_\w+/.test(`${stdout}${stderr}`)) {
        throw Object.assign(new Error('smbclient reported an error'), { stdout, stderr });
      }
      return stdout;
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; message: string };
      const status = /NT_STATUS_\w+/.exec(`${e.stdout ?? ''}${e.stderr ?? ''}`)?.[0];
      throw new Error(
        explain(status) ?? `The NAS share could not be used: ${status ?? e.message}`,
        {
          cause: error,
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async list(): Promise<BackupFile[]> {
    const out = await this.command('ls');
    const files: BackupFile[] = [];
    for (const line of out.split('\n')) {
      const match = /^\s+(\S+\.smbk)\s+[A-Za-z]*\s+(\d+)\s/.exec(line);
      if (match && FILE_PATTERN.test(match[1]!)) {
        files.push({ name: match[1]!, size: Number(match[2]) });
      }
    }
    return files;
  }

  private async sizeOf(name: string): Promise<number | null> {
    const out = await this.command(`ls "${name}"`);
    for (const line of out.split('\n')) {
      const match = /^\s+(\S+)\s+[A-Za-z]*\s+(\d+)\s/.exec(line);
      if (match?.[1] === name) return Number(match[2]);
    }
    return null;
  }

  async put(localPath: string, name: string): Promise<void> {
    // Uploaded under another name and measured first, so a cut-off copy never looks like a
    // backup.
    const partial = `${name}.partial`;
    try {
      await this.command(`put "${localPath}" "${partial}"`);
      if ((await this.sizeOf(partial)) !== (await stat(localPath)).size) {
        throw new Error('The copy on the NAS is incomplete. Is the share full?');
      }
      await this.command(`rename "${partial}" "${name}"`);
    } catch (error) {
      await this.command(`del "${partial}"`).catch(() => undefined);
      throw error;
    }
  }

  async get(name: string, localPath: string): Promise<void> {
    await this.command(`get "${name}" "${localPath}"`);
    if ((await this.sizeOf(name)) !== (await stat(localPath)).size) {
      throw new Error('The backup did not arrive whole from the NAS. Try again.');
    }
  }

  async remove(name: string): Promise<void> {
    await this.command(`del "${name}"`);
  }

  async test(): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'sm-smbtest-'));
    try {
      const file = join(dir, 'test');
      await writeFile(file, 'SupportMain backup test');
      const name = `supportmain-test-${randomBytes(4).toString('hex')}.tmp`;
      await this.command(`put "${file}" "${name}"`);
      await this.command(`del "${name}"`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function explain(status: string | undefined): string | null {
  switch (status) {
    case 'NT_STATUS_LOGON_FAILURE':
      return 'The NAS refused the user name or password.';
    case 'NT_STATUS_DISK_FULL':
      return 'The NAS share is full.';
    case 'NT_STATUS_ACCESS_DENIED':
      return 'The NAS does not let this user write there.';
    case 'NT_STATUS_BAD_NETWORK_NAME':
      return 'The NAS has no share with that name.';
    case 'NT_STATUS_OBJECT_NAME_NOT_FOUND':
    case 'NT_STATUS_OBJECT_PATH_NOT_FOUND':
      return 'That folder does not exist in the share.';
    case 'NT_STATUS_HOST_UNREACHABLE':
    case 'NT_STATUS_IO_TIMEOUT':
    case 'NT_STATUS_CONNECTION_REFUSED':
      return 'The NAS could not be reached at that address.';
    default:
      return null;
  }
}

/** A folder on the server: the built-in backups folder, or a mounted drive or share. */
export class FolderTarget implements BackupTarget {
  constructor(
    private readonly folder: string,
    /** When given, the folder must really be inside it (links are followed first). */
    private readonly within: string | null = null,
  ) {}

  private async dir(): Promise<string> {
    let real: string;
    try {
      real = await realpath(this.folder);
      if (!(await stat(real)).isDirectory()) throw new Error('not a folder');
    } catch {
      throw new Error(`The folder ${this.folder} does not exist on the server. Is it mounted?`);
    }
    if (this.within) {
      const root = await realpath(this.within);
      if (real !== root && !real.startsWith(root + sep)) {
        throw new Error(`The folder must be inside ${this.within}.`);
      }
    }
    return real;
  }

  async list(): Promise<BackupFile[]> {
    const dir = await this.dir();
    const files: BackupFile[] = [];
    for (const name of await readdir(dir)) {
      if (!FILE_PATTERN.test(name)) continue;
      const info = await stat(join(dir, name)).catch(() => null);
      if (info?.isFile()) files.push({ name, size: info.size });
    }
    return files;
  }

  async put(localPath: string, name: string): Promise<void> {
    const dir = await this.dir();
    const partial = join(dir, `${name}.partial`);
    try {
      await copyFile(localPath, partial);
      if ((await stat(partial)).size !== (await stat(localPath)).size) {
        throw new Error(`The copy in ${this.folder} is incomplete. Is the drive full?`);
      }
      await rename(partial, join(dir, name));
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    await ownLikeFolder(dir, name);
  }

  async get(name: string, localPath: string): Promise<void> {
    await copyFile(join(await this.dir(), name), localPath);
  }

  async remove(name: string): Promise<void> {
    await rm(join(await this.dir(), name), { force: true });
  }

  async test(): Promise<void> {
    const file = join(await this.dir(), `supportmain-test-${randomBytes(4).toString('hex')}.tmp`);
    try {
      await writeFile(file, 'SupportMain backup test', { flag: 'wx' });
    } catch {
      throw new Error(`Nothing can be written to ${this.folder}. Check its permissions.`);
    }
    await rm(file, { force: true });
  }
}

/** Gives a new file to whoever owns the folder, so they can copy it without sudo. */
export async function ownLikeFolder(dir: string, name: string): Promise<void> {
  try {
    const { uid, gid } = await stat(dir);
    await chown(join(dir, name), uid, gid);
  } catch {
    // A network folder may not allow it; the file is fine as it is.
  }
}
