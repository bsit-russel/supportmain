import { z } from 'zod';

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-ZA', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const flag = z
  .enum(['true', 'false'], { message: 'must be "true" or "false"' })
  .default('false')
  .transform((value) => value === 'true');

const host = z
  .string({ message: 'is required' })
  .min(1, 'is required')
  .regex(
    /^[A-Za-z0-9.-]+$/,
    'must be a host name such as desk.example.com, without http:// or a path',
  );

/** An optional setting: empty counts as not set. */
const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value ? value : undefined));

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_TIME_ZONE: z
    .string({ message: 'is required' })
    .refine(isValidTimeZone, 'must be a valid time zone name such as Africa/Johannesburg'),
  DATABASE_URL: z
    .string({ message: 'is required' })
    .regex(/^postgres(ql)?:\/\//, 'must start with postgres:// or postgresql://'),
  DESK_HOST: host,
  PORTAL_HOST: host,
  KB_HOST: host,
  ENABLE_IMAPS_LOGIN: flag,
  ENABLE_POP3S_LOGIN: flag,
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(1440).default(480),
  SESSION_MAX_HOURS: z.coerce.number().int().min(1).max(2160).default(168),
  SIGN_IN_MAX_ATTEMPTS: z.coerce.number().int().min(3).max(100).default(5),
  SIGN_IN_LOCKOUT_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  MFA_ENCRYPTION_KEY: z
    .string({ message: 'is required (generate one with: openssl rand -base64 32)' })
    .refine(
      (value) => Buffer.from(value, 'base64').length === 32,
      'must be 32 random bytes in base64 (generate one with: openssl rand -base64 32)',
    ),
  MS_TENANT_ID: optionalText,
  MS_CLIENT_ID: optionalText,
  MS_CLIENT_SECRET: optionalText,
  MAIL_FROM_ADDRESS: optionalText,
  CADDY_ADMIN_SOCKET: optionalText,
  CERTS_DIR: z.string().trim().min(1).default('/data/certs'),
  CERTS_PROXY_DIR: z.string().trim().min(1).default('/certs'),
  FILES_DIR: z.string().trim().min(1).default('/data/files'),
  DOWNLOADS_DIR: z.string().trim().min(1).default('/data/downloads'),
  UPDATER_DIR: z.string().trim().min(1).default('/updater'),
  UPDATE_REPO: z
    .string()
    .trim()
    .regex(/^[\w.-]+\/[\w.-]+$/, 'must look like owner/repo')
    .default('bsit-russel/supportmain'),
  UPDATE_CHECK: z
    .enum(['true', 'false'])
    .default('true')
    .transform((x) => x === 'true'),
  CLAMAV_HOST: optionalText,
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  MAX_ATTACHMENT_MB: z.coerce.number().int().min(1).max(500).default(25),
  VAPID_PUBLIC_KEY: optionalText,
  VAPID_PRIVATE_KEY: optionalText,
  VAPID_SUBJECT: optionalText,
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  timeZone: string;
  databaseUrl: string;
  hosts: { desk: string; portal: string; kb: string };
  /** Mail-server sign-in stays off unless these flags are set. */
  enableImapsLogin: boolean;
  enablePop3sLogin: boolean;
  /** Sessions end after this long without activity, and in any case after maxHours. */
  session: { idleMinutes: number; maxHours: number };
  /** After maxAttempts wrong passwords in a row, password sign-in is refused for lockoutMinutes. */
  lockout: { maxAttempts: number; lockoutMinutes: number };
  /** Key that encrypts authenticator-app secrets in the database (32 bytes). */
  mfaEncryptionKey: Buffer;
  /**
   * The Microsoft 365 app (docs/entra-setup.md), or null when not set up. It is used for
   * Microsoft sign-in and for reading and sending mail as the support mailbox, whose address
   * is set in Admin, Mail (not here).
   */
  microsoft: {
    tenantId: string;
    clientId: string;
    clientSecret: string;
    /** Optional fallback sender; the mailbox set in Admin, Mail takes over once it is given. */
    mailFrom: string | null;
  } | null;
  /**
   * The web server's admin address (inside the Docker network) and where an uploaded
   * certificate is kept: `dir` here, seen by the web server as `proxyDir`. Null adminSocket
   * means the setup wizard can save site settings but not apply them.
   */
  proxy: { adminSocket: string | null; certsDir: string; proxyDir: string };
  /** Where attachments are stored on local disk, and the largest one accepted. */
  files: { dir: string; maxBytes: number };
  /** Where a backup waits to be downloaded. */
  downloadsDir: string;
  /** Software updates: the folder shared with the host's update service, the GitHub repository to check, and whether to check at all. */
  updates: { dir: string; repo: string; check: boolean };
  /** The ClamAV daemon that scans attachments, or null when none is set up. */
  clamav: { host: string; port: number } | null;
  /** Keys for web push (notifications with the tab closed), or null when not set up. */
  push: { publicKey: string; privateKey: string; subject: string } | null;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(
      [
        'SupportMain cannot start: the environment is not set up correctly.',
        ...problems.map((p) => `  - ${p}`),
        'Fix these in your .env file (see .env.example) and start again.',
      ].join('\n'),
    );
    this.name = 'ConfigError';
  }
}

/** Reads and validates settings. Throws a ConfigError listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const v = result.data;
  const msValues = [v.MS_TENANT_ID, v.MS_CLIENT_ID, v.MS_CLIENT_SECRET];
  const msSet = msValues.filter(Boolean).length;
  const problems: string[] = [];
  if (msSet > 0 && msSet < 3) {
    problems.push('MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET: set all three, or none');
  }
  if (msSet === 0 && v.MAIL_FROM_ADDRESS) {
    problems.push('MAIL_FROM_ADDRESS needs MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET');
  }
  const pushSet = [v.VAPID_PUBLIC_KEY, v.VAPID_PRIVATE_KEY].filter(Boolean).length;
  if (pushSet === 1) problems.push('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY: set both, or neither');
  if (v.MS_TENANT_ID && !GUID.test(v.MS_TENANT_ID)) {
    problems.push('MS_TENANT_ID: must be the Directory (tenant) ID, like 12345678-1234-...');
  }
  if (v.MS_CLIENT_ID && !GUID.test(v.MS_CLIENT_ID)) {
    problems.push('MS_CLIENT_ID: must be the Application (client) ID, like 12345678-1234-...');
  }
  if (v.MAIL_FROM_ADDRESS && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.MAIL_FROM_ADDRESS)) {
    problems.push('MAIL_FROM_ADDRESS: must be an email address');
  }
  if (problems.length) throw new ConfigError(problems);
  return {
    nodeEnv: v.NODE_ENV,
    port: v.API_PORT,
    timeZone: v.APP_TIME_ZONE,
    databaseUrl: v.DATABASE_URL,
    hosts: { desk: v.DESK_HOST, portal: v.PORTAL_HOST, kb: v.KB_HOST },
    enableImapsLogin: v.ENABLE_IMAPS_LOGIN,
    enablePop3sLogin: v.ENABLE_POP3S_LOGIN,
    session: { idleMinutes: v.SESSION_IDLE_MINUTES, maxHours: v.SESSION_MAX_HOURS },
    lockout: { maxAttempts: v.SIGN_IN_MAX_ATTEMPTS, lockoutMinutes: v.SIGN_IN_LOCKOUT_MINUTES },
    mfaEncryptionKey: Buffer.from(v.MFA_ENCRYPTION_KEY, 'base64'),
    proxy: {
      adminSocket: v.CADDY_ADMIN_SOCKET ?? null,
      certsDir: v.CERTS_DIR,
      proxyDir: v.CERTS_PROXY_DIR,
    },
    files: { dir: v.FILES_DIR, maxBytes: v.MAX_ATTACHMENT_MB * 1024 * 1024 },
    downloadsDir: v.DOWNLOADS_DIR,
    updates: { dir: v.UPDATER_DIR, repo: v.UPDATE_REPO, check: v.UPDATE_CHECK },
    clamav: v.CLAMAV_HOST ? { host: v.CLAMAV_HOST, port: v.CLAMAV_PORT } : null,
    push:
      pushSet === 2
        ? {
            publicKey: v.VAPID_PUBLIC_KEY!,
            privateKey: v.VAPID_PRIVATE_KEY!,
            subject: v.VAPID_SUBJECT ?? `https://${v.DESK_HOST}`,
          }
        : null,
    microsoft:
      msSet === 3
        ? {
            tenantId: v.MS_TENANT_ID!,
            clientId: v.MS_CLIENT_ID!,
            clientSecret: v.MS_CLIENT_SECRET!,
            mailFrom: v.MAIL_FROM_ADDRESS ?? null,
          }
        : null,
  };
}
