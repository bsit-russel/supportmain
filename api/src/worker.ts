import { Pool } from 'pg';
import { ConfigError, loadConfig } from './config/config';
import { registerHandlers } from './jobs/handlers';
import { openJobQueue } from './jobs/queue';
import { GoogleConnectorFactory } from './mail/gmail-connector';
import { RuntimeMailer } from './mail/mailer';
import { RuntimeSettings } from './runtime-settings/runtime-settings';

/**
 * The background worker: a separate process from the API that runs queued jobs
 * (sending email, checking mailboxes, SLA timers and so on, as they are built).
 * Start it with: node dist/worker.js
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  // Connects as the limited app user, so row-level security applies to every job.
  const pool = new Pool({ connectionString: config.databaseUrl });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  pool.on('connect', (client) => client.on('error', () => undefined));
  const boss = await openJobQueue(config.databaseUrl, { maintenance: true });
  const runtime = new RuntimeSettings(pool, config);
  await registerHandlers(boss, pool, {
    mailer: new RuntimeMailer(() => runtime.microsoft(), fetch, {
      provider: () => runtime.mailProvider(),
      connectors: new GoogleConnectorFactory(async () => {
        const g = await runtime.google();
        return g?.refreshToken
          ? {
              clientId: g.clientId,
              clientSecret: g.clientSecret,
              refreshToken: g.refreshToken,
              connectedAddress: g.connectedAddress,
            }
          : null;
      }),
      mailFrom: config.microsoft?.mailFrom ?? null,
    }),
    resolve: async () => ({
      deskHost: (await runtime.site()).desk,
      microsoft: ((await runtime.microsoft())?.signInEnabled ?? false) === true,
    }),
  });
  if ((await runtime.mailProvider()) === 'microsoft' && !(await runtime.microsoft())) {
    console.warn(
      'Microsoft 365 is not set up yet, so jobs that send email will fail until it is (Admin, Setup, or docs/entra-setup.md).',
    );
  }
  console.log('Worker started and waiting for jobs.');

  let stopping = false;
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`Worker stopping (${signal}); finishing jobs in progress.`);
    await boss.stop({ graceful: true, timeout: 20_000 });
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch((error: unknown) => {
  console.error('Worker failed to start:', error);
  process.exit(1);
});
