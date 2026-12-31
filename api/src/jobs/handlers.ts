import type { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';
import {
  sendEmailChangedNotice,
  sendInviteEmail,
  sendPasswordResetEmail,
} from '../auth/password-reset';
import type { Mailer } from '../mail/mailer';
import { workOrganisationJobs } from './jobs';
import { QUEUES } from './queue';

export interface HandlerDeps {
  mailer: Mailer;
  /**
   * Looked up for each job (the setup wizard can change them while the worker runs): the
   * desk's address for links in emails, and whether Microsoft sign-in is on, so invitations
   * can mention it.
   */
  resolve: () => Promise<{ deskHost: string; microsoft: boolean }>;
}

/** Registers a handler for every queue. New job types are added here. */
export async function registerHandlers(boss: PgBoss, pool: Pool, deps: HandlerDeps): Promise<void> {
  await workOrganisationJobs(boss, pool, QUEUES.ping, async (client) => {
    await client.query('SELECT 1');
  });
  await workOrganisationJobs<{ userId: string; byAdmin?: boolean }>(
    boss,
    pool,
    QUEUES.passwordResetEmail,
    async (client, data) =>
      sendPasswordResetEmail(
        client,
        data.userId,
        { mailer: deps.mailer, ...(await deps.resolve()) },
        data.byAdmin,
      ),
  );
  await workOrganisationJobs<{ userId: string }>(
    boss,
    pool,
    QUEUES.inviteEmail,
    async (client, data) =>
      sendInviteEmail(client, data.userId, { mailer: deps.mailer, ...(await deps.resolve()) }),
  );
  await workOrganisationJobs<{ userId: string; oldEmail: string }>(
    boss,
    pool,
    QUEUES.emailChangedEmail,
    async (client, data) =>
      sendEmailChangedNotice(client, data.userId, data.oldEmail, { mailer: deps.mailer }),
  );
}
