/** What the backup service needs from the server's settings (compose.yaml passes them in). */
export interface BackupEnv {
  /** The database owner: a backup must read every table, a restore must create databases. */
  adminUrl: string;
  /** To let the app user log in again after a restore on a new server. */
  appPassword: string | undefined;
  /** Encrypts the passwords kept in the database (MFA_ENCRYPTION_KEY). */
  secretKey: Buffer;
  filesDir: string;
  /** Where a copy waits for the person downloading it: its own volume, shared with the API. */
  downloadsDir: string;
  /** The backups folder on the server, which always gets a copy. */
  backupDir: string;
  /** Folders chosen on screen must be inside this one (mounted drives and shares). */
  mountRoot: string;
  timeZone: string;
  vapidPublicKey: string;
  /** Extra files (attachments) are given to this user: the one the API runs as. */
  filesOwner: number | null;
}

export function backupEnv(env: NodeJS.ProcessEnv = process.env): BackupEnv {
  const adminUrl = env.DATABASE_ADMIN_URL;
  const key = Buffer.from(env.MFA_ENCRYPTION_KEY ?? '', 'base64');
  if (!adminUrl || key.length !== 32) {
    throw new Error('The backup service needs DATABASE_ADMIN_URL and MFA_ENCRYPTION_KEY.');
  }
  return {
    adminUrl,
    appPassword: env.APP_DB_PASSWORD,
    secretKey: key,
    filesDir: env.FILES_DIR ?? '/data/files',
    downloadsDir: env.DOWNLOADS_DIR ?? '/data/downloads',
    backupDir: env.BACKUP_DIR ?? '/data/backups',
    mountRoot: env.BACKUP_MOUNT_ROOT ?? '/mnt',
    timeZone: env.APP_TIME_ZONE ?? 'Africa/Johannesburg',
    vapidPublicKey: env.VAPID_PUBLIC_KEY ?? '',
    filesOwner: 1000,
  };
}
