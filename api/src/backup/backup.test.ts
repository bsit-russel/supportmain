import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { BackupsView } from '@supportmain/shared';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { decryptSecret, encryptSecret } from '../auth/mfa';
import { hashPassword } from '../auth/passwords';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { createBackup, extractBackup } from './archive';
import { BackupService } from './backup.service';
import type { BackupEnv } from './env';
import { decryptStream, encryptStream } from './format';
import { finishRestore, restoreBackup } from './restore';
import { BackupRunner } from './runner';
import { backupDue, fileName, filesToDelete } from './schedule';
import { SmbTarget, smbProblem } from './targets';

const toolsPresentSync = () => {
  try {
    execFileSync(process.env.PG_DUMP ?? 'pg_dump', ['--version']);
    return true;
  } catch {
    return false;
  }
};

const through = async (data: Buffer, stream: NodeJS.ReadWriteStream) => {
  Readable.from([data]).pipe(stream);
  return buffer(stream);
};

describe('backup file encryption', () => {
  it('gives back what went in, over several chunks', async () => {
    for (const size of [0, 10, 64 * 1024, 200_000]) {
      const data = randomBytes(size);
      const sealed = await through(data, await encryptStream('correct horse battery'));
      expect(await through(sealed, decryptStream('correct horse battery'))).toEqual(data);
    }
  });

  it('refuses a wrong password, a changed file and a cut-off file', async () => {
    const sealed = await through(
      randomBytes(200_000),
      await encryptStream('correct horse battery'),
    );
    const open = (data: Buffer, password = 'correct horse battery') =>
      new Promise((resolve, reject) => {
        const stream = decryptStream(password);
        stream.on('error', reject).on('end', resolve).resume();
        stream.end(data);
      });
    await expect(open(sealed, 'wrong password here')).rejects.toThrow('password is wrong');
    const changed = Buffer.from(sealed);
    changed[changed.length - 40]! ^= 1;
    await expect(open(changed)).rejects.toThrow('password is wrong');
    // Cut exactly after the first chunk: only the last-chunk mark shows it.
    await expect(open(sealed.subarray(0, 6 + 16 + 4 + 65536 + 16))).rejects.toThrow('cut off');
  });
});

describe('backup schedule and retention', () => {
  const zone = 'Africa/Johannesburg';

  it('is due once a day from the set time, in the local zone', () => {
    const before = new Date('2027-01-05T22:59:00Z'); // 00:59 on the 6th
    const after = new Date('2027-01-05T23:00:00Z');
    expect(backupDue(before, zone, '01:00', '2027-01-05')).toBe(false);
    expect(backupDue(after, zone, '01:00:00', '2027-01-05')).toBe(true);
    expect(backupDue(after, zone, '01:00', '2027-01-06')).toBe(false);
  });

  it('keeps the newest of each recent day and week, and never another install’s files', () => {
    const org = 'abcdef12-0000-0000-0000-000000000000';
    const names = [];
    for (let day = 0; day < 60; day++) {
      names.push(fileName(org, new Date(Date.UTC(2027, 0, 1 + day, 10)), zone));
    }
    const other = 'supportmain-99999999-20270101-010000.smbk';
    const gone = filesToDelete([...names, other, 'notes.txt'], org, 7, 4);
    const kept = names.filter((n) => !gone.includes(n));
    expect(gone).not.toContain(other);
    // 7 days (which include two Sundays already kept as their week's newest) and 2 older weeks.
    expect(kept.length).toBeGreaterThanOrEqual(9);
    expect(kept.length).toBeLessThanOrEqual(10);
    expect(kept).toContain(names.at(-1));
  });

  it('holds SMB details to what smbclient can be given safely', () => {
    const ok = { host: '192.0.2.10', share: 'backups', folder: 'support main/x', user: 'a\\b' };
    expect(smbProblem(ok)).toBeNull();
    for (const bad of [
      { ...ok, host: '//nas' },
      { ...ok, share: 'a/b' },
      { ...ok, folder: '../x' },
      { ...ok, folder: 'x"; del *' },
      { ...ok, password: 'a\nb' },
    ]) {
      expect(smbProblem(bad), JSON.stringify(bad)).not.toBeNull();
    }
  });
});

describe('a NAS that cuts a file short', () => {
  it('is not counted as a copy, even when smbclient says it worked', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-smb-'));
    const log = join(dir, 'log');
    const binary = join(dir, 'smbclient');
    // Answers every "ls" with a 3-byte file and succeeds at everything else.
    await writeFile(
      binary,
      `#!/bin/sh
for last; do :; done
echo "$last" >> ${log}
case "$last" in ls*) echo "  x.smbk.partial      A        3  Mon Jan  1 00:00:00 2027" ;; esac
`,
      { mode: 0o755 },
    );
    const file = join(dir, 'x.smbk');
    await writeFile(file, 'longer than three');
    const nas = { host: 'nas', share: 's', folder: '', user: 'u', password: 'p' };
    await expect(new SmbTarget(nas, binary).put(file, 'x.smbk')).rejects.toThrow('incomplete');
    const commands = await readFile(log, 'utf8');
    expect(commands).not.toContain('rename');
    expect(commands).toContain('del "x.smbk.partial"');
    await rm(dir, { recursive: true, force: true });
  });
});

// The CI runner has no PostgreSQL tools of its own; it points PG_DUMP at the database image's.
const tools = toolsPresentSync();

// Restores are slow where the pg tools start in a container of their own, as in CI.
describe.skipIf(!testDatabaseUrl || !tools)('backing up and restoring', { timeout: 90_000 }, () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let dir: string;
  let env: BackupEnv;
  let runner: BackupRunner;
  const key = Buffer.alloc(32, 7);
  const users = new Map<string, string>();
  const password = 'a long admin password';
  const passphrase = 'correct horse battery';

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DOWNLOADS_DIR: join(dir, 'downloads'),
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: key.toString('base64'),
    });

  async function as(name: string): Promise<string> {
    const value = await withOrganisation(db.appPool, ORG, (client) =>
      createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
    );
    return `${SESSION_COOKIE}=${value}`;
  }
  const call = (method: string, path: string, cookie: string, body?: unknown) =>
    fetch(`${base}/backups${path}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const settings = (extra: object = {}) => ({
    enabled: true,
    runAt: '01:00',
    keepDaily: 7,
    keepWeekly: 4,
    targetType: 'none',
    targetPath: '',
    smbHost: '',
    smbShare: '',
    smbFolder: '',
    smbUser: '',
    ...extra,
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'backup-'));
    await mkdir(join(dir, 'files', ORG), { recursive: true });
    await mkdir(join(dir, 'mnt', 'nas'), { recursive: true });
    await writeFile(join(dir, 'files', ORG, 'attachment'), 'the original file');
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    await db.pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
      await hashPassword(password),
      users.get('admin'),
    ]);
    const adminUrl = new URL(testDatabaseUrl!);
    adminUrl.pathname = new URL(db.appUrl).pathname;
    env = {
      adminUrl: adminUrl.toString(),
      appPassword: 'supportmain-test',
      secretKey: key,
      filesDir: join(dir, 'files'),
      downloadsDir: join(dir, 'downloads'),
      backupDir: join(dir, 'backups'),
      mountRoot: join(dir, 'mnt'),
      timeZone: 'Africa/Johannesburg',
      vapidPublicKey: '',
      filesOwner: null,
    };
    runner = new BackupRunner(env);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useFactory({
        factory: () => {
          const pool = new Pool({ connectionString: db.appUrl });
          pool.on('error', () => undefined);
          return pool;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    const admin = new Client({ connectionString: testDatabaseUrl });
    await admin.connect();
    const name = new URL(db.appUrl).pathname.slice(1);
    await admin.query(`DROP DATABASE IF EXISTS "${name}_before_restore" WITH (FORCE)`);
    await admin.end();
    await db.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it('lists saved backups and recent activity newest first', async () => {
    // The demo organisation's short ID is all digits, which the sort must not take for a date.
    const at = ['20270103-010000', '20270105-010000', '20270104-235959'];
    const names = at.map((t) => `supportmain-00000000-${t}.smbk`);
    await withOrganisation(db.appPool, ORG, async (client) => {
      for (const name of names) {
        await client.query(
          `INSERT INTO backup_files (organisation_id, location, name, size_bytes)
           VALUES ($1, 'local', $2, 1)`,
          [ORG, name],
        );
      }
    });
    for (const day of ['02', '06', '04']) {
      await db.pool.query(
        `INSERT INTO backup_runs (organisation_id, kind, trigger, state, requested_at)
         VALUES ($1, 'test', 'manual', 'succeeded', $2)`,
        [ORG, `2027-01-${day}T10:00:00Z`],
      );
    }
    const view = (await (await call('GET', '', await as('admin'))).json()) as BackupsView;
    await db.pool.query('DELETE FROM backup_files');
    await db.pool.query('DELETE FROM backup_runs');
    expect(view.files.map((f) => f.name)).toEqual([names[1], names[2], names[0]]);
    expect(view.runs.map((r) => r.requestedAt.slice(8, 10))).toEqual(['06', '04', '02']);
  });

  it('is for super admins only', async () => {
    for (const who of ['lerato', 'anika', 'sipho']) {
      const cookie = await as(who);
      expect((await call('GET', '', cookie)).status, who).toBe(403);
      expect((await call('PUT', '/settings', cookie, settings())).status, who).toBe(403);
      expect((await call('POST', '/run', cookie)).status, who).toBe(403);
    }
  });

  it('asks for the password again before the backup password or destination changes', async () => {
    const admin = await as('admin');
    expect((await call('POST', '/run', admin)).status).toBe(409);
    expect((await call('PUT', '/settings', admin, settings({ passphrase }))).status).toBe(403);
    expect(
      (await call('PUT', '/settings', admin, settings({ passphrase: 'short', password }))).status,
    ).toBe(400);
    const target = { targetType: 'path', targetPath: join(dir, 'mnt', 'nas') };
    const saved = await call(
      'PUT',
      '/settings',
      admin,
      settings({ passphrase, password, ...target }),
    );
    expect(saved.status).toBe(200);
    const view = (await saved.json()) as BackupsView;
    expect(view.settings.hasPassphrase).toBe(true);
    expect(JSON.stringify(view)).not.toContain(passphrase);
    // A change that moves nothing needs no password.
    expect(
      (await call('PUT', '/settings', admin, settings({ keepDaily: 9, ...target }))).status,
    ).toBe(200);
    // Keeping fewer, or stopping, needs it: that is how a stolen session would thin them out.
    for (const less of [{ keepDaily: 1 }, { enabled: false }]) {
      const change = settings({ ...less, ...target });
      expect((await call('PUT', '/settings', admin, change)).status).toBe(403);
    }
  });

  it('backs up to the server and the second place, once a night', async () => {
    await runner.tick(new Date('2027-01-05T23:30:00Z'));
    await runner.tick(new Date('2027-01-05T23:31:00Z'));
    const view = (await (await call('GET', '', await as('admin'))).json()) as BackupsView;
    expect(view.runs.map((r) => [r.trigger, r.state, r.copyState])).toEqual([
      ['schedule', 'succeeded', 'copied'],
    ]);
    expect(view.files.map((f) => f.location)).toEqual(['local', 'remote']);
    expect(await readdir(env.backupDir)).toHaveLength(1);
  });

  it('hands a backup, still encrypted, to the super admin who asked, once', async () => {
    const admin = await as('admin');
    const before = (await (await call('GET', '', admin)).json()) as BackupsView;
    const file = before.files.find((f) => f.location === 'local')!;
    const ask = { name: file.name, location: file.location };
    expect((await call('POST', '/download', await as('lerato'), ask)).status).toBe(403);
    expect((await call('POST', '/download', admin, ask)).status).toBe(403); // no password
    const asked = await call('POST', '/download', admin, { ...ask, password });
    expect(asked.status).toBe(202);
    const id = ((await asked.json()) as BackupsView).runs[0]!.id;
    expect((await call('GET', `/download/${id}`, admin)).status).toBe(404); // not ready yet

    await runner.tick(new Date());
    expect((await call('GET', `/download/${id}`, await as('lerato'))).status).toBe(403);
    expect((await call('HEAD', `/download/${id}`, admin)).status).toBe(405);
    const sent = await call('GET', `/download/${id}`, admin);
    expect(sent.status).toBe(200);
    expect(sent.headers.get('content-disposition')).toContain(file.name);
    expect(Buffer.from(await sent.arrayBuffer())).toEqual(
      await readFile(join(env.backupDir, file.name)),
    );
    expect((await call('GET', `/download/${id}`, admin)).status).toBe(404);
    expect(await readdir(env.downloadsDir)).toEqual([]);
  });

  it('never writes or deletes through a link the web side planted', async () => {
    const admin = await as('admin');
    const view = (await (await call('GET', '', admin)).json()) as BackupsView;
    const { name, location } = view.files.find((f) => f.location === 'local')!;
    const asked = await call('POST', '/download', admin, { name, location, password });
    const id = ((await asked.json()) as BackupsView).runs[0]!.id;
    const victim = join(dir, 'victim');
    await writeFile(victim, 'keep me');
    await mkdir(env.downloadsDir, { recursive: true });
    await symlink(victim, join(env.downloadsDir, id));
    await runner.tick(new Date());
    expect(await readFile(victim, 'utf8')).toBe('keep me');
  });

  it('removes a download nobody fetched', async () => {
    const admin = await as('admin');
    const view = (await (await call('GET', '', admin)).json()) as BackupsView;
    const { name, location } = view.files.find((f) => f.location === 'remote')!;
    expect((await call('POST', '/download', admin, { name, location, password })).status).toBe(202);
    await runner.tick(new Date());
    expect(await readdir(env.downloadsDir)).toHaveLength(1);
    await runner.tick(new Date(Date.now() + 16 * 60_000));
    expect(await readdir(env.downloadsDir)).toEqual([]);
  });

  it('refuses a folder outside the mounted drives and reports the failed copy', async () => {
    const admin = await as('admin');
    await call(
      'PUT',
      '/settings',
      admin,
      settings({ targetType: 'path', targetPath: dir, password }),
    );
    expect((await call('POST', '/run', admin)).status).toBe(202);
    await runner.tick(new Date('2027-01-06T08:00:00Z'));
    const view = (await (await call('GET', '', admin)).json()) as BackupsView;
    expect(view.runs[0]).toMatchObject({ state: 'failed', copyState: 'failed' });
    await app.get(BackupService).tick();
    const { rows } = await db.pool.query("SELECT title FROM notifications WHERE kind = 'backup'");
    expect(rows.map((r) => r.title)).toContain('A backup failed');
  });

  it('restores onto a server with a different key, keeping the passwords readable', async () => {
    await db.pool.query('UPDATE users SET totp_secret = $1 WHERE id = $2', [
      encryptSecret('JBSWY3DPEHPK3PXP', key),
      users.get('admin'),
    ]);
    await createBackup(env, passphrase, 'supportmain-00000000-20270107-010000.smbk');
    // Things that happen after the backup, which the restore undoes.
    await db.pool.query("UPDATE users SET display_name = 'Changed later' WHERE id = $1", [
      users.get('admin'),
    ]);
    await writeFile(join(env.filesDir, ORG, 'attachment'), 'changed later');
    await as('admin');
    const path = join(env.backupDir, 'supportmain-00000000-20270107-010000.smbk');

    await expect(restoreBackup(env, path, 'not the password')).rejects.toThrow('password is wrong');
    expect(await readFile(join(env.filesDir, ORG, 'attachment'), 'utf8')).toBe('changed later');

    const newKey = Buffer.alloc(32, 9);
    await restoreBackup({ ...env, secretKey: newKey }, path, passphrase);
    const after = new Client({ connectionString: env.adminUrl });
    await after.connect();
    const { rows } = await after.query(
      'SELECT display_name, totp_secret FROM users WHERE id = $1',
      [users.get('admin')],
    );
    expect(rows[0].display_name).not.toBe('Changed later');
    expect(decryptSecret(rows[0].totp_secret, newKey)).toBe('JBSWY3DPEHPK3PXP');
    expect((await after.query('SELECT 1 FROM sessions')).rowCount).toBe(0);
    await after.end();
    expect(await readFile(join(env.filesDir, ORG, 'attachment'), 'utf8')).toBe('the original file');

    // The app user still works, with row-level security, on the restored database.
    const appUser = new Pool({ connectionString: db.appUrl });
    const seen = await withOrganisation(appUser, ORG, (c) => c.query('SELECT 1 FROM users'));
    expect(seen.rowCount).toBeGreaterThan(0);
    expect((await appUser.query('SELECT 1 FROM users')).rowCount).toBe(0);
    await appUser.end();
  });

  it('records the restore and keeps a copy of what it replaced', async () => {
    const file = join(env.backupDir, 'supportmain-00000000-20270107-010000.smbk');
    await restoreBackup(env, file, passphrase);
    const after = new Client({ connectionString: env.adminUrl });
    await after.connect();
    const audit = await after.query("SELECT 1 FROM audit_events WHERE action = 'backup.restored'");
    expect(audit.rowCount).toBe(1);
    const run = await after.query(
      "SELECT state FROM backup_runs WHERE kind = 'restore' ORDER BY requested_at DESC LIMIT 1",
    );
    expect(run.rows[0].state).toBe('succeeded');
    await after.end();
    const kept = await readdir(env.backupDir);
    expect(kept.filter((n) => n.endsWith('-before-restore.smbk'))).toHaveLength(1);
  });

  it('finishes a restore that was stopped while moving the attachments', async () => {
    const name = new URL(env.adminUrl).pathname.slice(1);
    await mkdir(join(env.filesDir, '.restoring', 'files', ORG), { recursive: true });
    await writeFile(join(env.filesDir, '.restoring', 'files', ORG, 'attachment'), 'from backup');
    await writeFile(
      join(env.filesDir, '.restore-journal.json'),
      JSON.stringify({
        live: name,
        restored: `${name}_restoring`,
        runId: '00000000-0000-0000-0000-000000000000',
        message: '',
        phase: 'old-files',
      }),
    );
    expect(await finishRestore(env)).not.toBeNull();
    expect(await readFile(join(env.filesDir, ORG, 'attachment'), 'utf8')).toBe('from backup');
    expect(await finishRestore(env)).toBeNull();
    expect(await readdir(env.filesDir)).not.toContain('.restoring');
  });

  it('restores when there is no live database at all', async () => {
    const admin = new Client({ connectionString: testDatabaseUrl });
    await admin.connect();
    const name = new URL(env.adminUrl).pathname.slice(1);
    await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
    const file = join(env.backupDir, 'supportmain-00000000-20270107-010000.smbk');
    await restoreBackup(env, file, passphrase);
    const after = new Client({ connectionString: env.adminUrl });
    await after.connect();
    expect((await after.query('SELECT 1 FROM users')).rowCount).toBeGreaterThan(0);
    // Row-level security keeps the backup tables to their own organisation.
    await after.query('SET ROLE supportmain_app');
    for (const table of ['backup_settings', 'backup_runs', 'backup_files']) {
      expect((await after.query(`SELECT 1 FROM ${table}`)).rowCount, table).toBe(0);
    }
    await after.end();
  });

  it('accepts a database with an extra migration row, and refuses a newer one', async () => {
    const newest = async (when: number) => {
      const client = new Client({ connectionString: env.adminUrl });
      await client.connect();
      await client.query(
        "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('x', $1)",
        [when],
      );
      await client.end();
    };
    // Left over from a development branch: older than the newest one this version knows.
    await newest(1);
    const older = 'supportmain-00000000-20270108-010000.smbk';
    await createBackup(env, passphrase, older);
    await restoreBackup(env, join(env.backupDir, older), passphrase);
    await newest(9_999_999_999_999);
    const newer = 'supportmain-00000000-20270109-010000.smbk';
    await createBackup(env, passphrase, newer);
    await expect(restoreBackup(env, join(env.backupDir, newer), passphrase)).rejects.toThrow(
      'newer than this one',
    );
  });

  it('refuses a backup that holds a link', async () => {
    const src = join(dir, 'linked');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'manifest.json'), JSON.stringify({ format: 1 }));
    await symlink('/etc', join(src, 'files'));
    const packed = execFileSync('tar', ['--create', '--gzip', '--file=-', '-C', src, '.']);
    const path = join(dir, 'linked.smbk');
    await writeFile(
      path,
      await buffer(Readable.from([packed]).compose(await encryptStream(passphrase))),
    );
    const into = join(dir, 'unpacked-linked');
    await expect(extractBackup(path, passphrase, into)).rejects.toThrow('links or special files');
    expect(await readdir(into)).toEqual([]);
  });

  it('unpacks only what it packed', async () => {
    const into = join(dir, 'unpacked');
    await extractBackup(
      join(env.backupDir, 'supportmain-00000000-20270107-010000.smbk'),
      passphrase,
      into,
    );
    expect((await readdir(into)).sort()).toEqual(['database.dump', 'files', 'manifest.json']);
  });
});
