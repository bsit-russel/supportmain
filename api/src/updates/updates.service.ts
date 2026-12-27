import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ChangelogEntry, UpdateRunView, UpdatesView } from '@supportmain/shared';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService } from '../realtime/notifications.service';
import { compareVersions } from './changelog';
import { RELEASE_SOURCE, type ReleaseSource } from './release-source';
import { UpdaterFiles } from './updater-files';
import { currentVersion } from './version';

const TICK_MS = 5_000;
const CHECK_EVERY_MS = 24 * 3600_000;
const RETRY_AFTER_ERROR_MS = 3600_000;
/** A request the host's update service has not picked up after this long has failed. */
const NO_ANSWER_MS = 3 * 60_000;
/** A run whose service has said nothing for this long is called failed (the service died). */
const STALLED_MS = 45 * 60_000;

interface RunRow {
  id: string;
  from_version: string;
  to_version: string;
  state: UpdateRunView['state'];
  step: string;
  message: string;
  manual: boolean;
  requested_at: Date;
  finished_at: Date | null;
  requested_by_name: string | null;
}

const RUN_SQL = `SELECT r.id, r.from_version, r.to_version, r.state, r.step, r.message, r.manual,
                        r.requested_at, r.finished_at, u.display_name AS requested_by_name
                 FROM update_runs r LEFT JOIN users u ON u.id = r.requested_by`;

function runView(r: RunRow): UpdateRunView {
  return {
    id: r.id,
    fromVersion: r.from_version,
    toVersion: r.to_version,
    state: r.state,
    step: r.step,
    message: r.message,
    manual: r.manual,
    requestedAt: r.requested_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
    requestedBy: r.requested_by_name ?? 'Unknown',
  };
}

/**
 * Software updates. The API checks GitHub for a newer tagged release (daily, and on request),
 * tells the super admins, and, when one of them asks, writes a request for the update service
 * on the host (the API cannot rebuild its own containers). The service reports its progress in
 * a file, and this class copies it into `update_runs`, the audit log and the bell.
 */
@Injectable()
export class UpdatesService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Updates');
  private readonly files: UpdaterFiles;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RELEASE_SOURCE) private readonly source: ReleaseSource,
    private readonly notifications: NotificationsService,
  ) {
    this.files = new UpdaterFiles(config.updates.dir);
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** One pass over every organisation: follow a running update, and check daily. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const { rows } = await this.pool.query<{ id: string }>('SELECT app_organisation_ids() AS id');
      for (const org of rows) {
        try {
          await this.syncRun(org.id);
          await this.checkIfDue(org.id);
        } catch (error) {
          this.log.warn(`Update sweep failed for one organisation: ${String(error)}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async checkIfDue(organisationId: string): Promise<void> {
    if (!this.config.updates.check) return;
    const last = await withOrganisation(this.pool, organisationId, async (c) => {
      const { rows } = await c.query<{ checked_at: Date | null; check_error: string | null }>(
        'SELECT checked_at, check_error FROM update_checks',
      );
      return rows[0] ?? null;
    });
    // A failed check is tried again after an hour, a good one after a day.
    const wait = last?.check_error ? RETRY_AFTER_ERROR_MS : CHECK_EVERY_MS;
    if (last?.checked_at && Date.now() - last.checked_at.getTime() < wait) return;
    await this.check(organisationId, null);
  }

  /** Asks GitHub for the latest release, keeps the answer, and tells the super admins once. */
  async check(organisationId: string, by: ActiveSession | null): Promise<void> {
    if (!this.config.updates.check) return;
    let latest: Awaited<ReturnType<ReleaseSource['latest']>> | null = null;
    let error: string | null = null;
    try {
      latest = await this.source.latest();
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 300) : 'The check failed.';
    }
    const newer = latest && compareVersions(latest.version, currentVersion()) > 0 ? latest : null;
    const announce = await withOrganisation(this.pool, organisationId, async (client) => {
      await client.query(
        `INSERT INTO update_checks (organisation_id, latest_version, changelog, checked_at, check_error)
         VALUES ($1, $2, $3, now(), $4)
         ON CONFLICT (organisation_id) DO UPDATE SET
           latest_version = COALESCE($2, update_checks.latest_version),
           changelog = CASE WHEN $2::text IS NULL THEN update_checks.changelog ELSE $3::jsonb END,
           checked_at = now(), check_error = $4`,
        [organisationId, latest?.version ?? null, JSON.stringify(latest?.changelog ?? []), error],
      );
      if (by) {
        await recordAudit(client, organisationId, {
          action: 'update.checked',
          ...actorOf(by),
          details: { ok: error === null },
        });
      }
      if (!newer) return false;
      const { rowCount } = await client.query(
        `UPDATE update_checks SET notified_version = $1
         WHERE notified_version IS DISTINCT FROM $1`,
        [newer.version],
      );
      return (rowCount ?? 0) > 0;
    });
    if (announce && newer) {
      await this.tellSuperAdmins(
        organisationId,
        `SupportMain ${newer.version} is available`,
        'Open Settings, Admin, Updates to read what changed and update.',
      );
    }
  }

  private async tellSuperAdmins(organisationId: string, title: string, body: string) {
    const ids = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT DISTINCT u.id FROM users u JOIN role_grants g ON g.user_id = u.id
         WHERE g.role = 'global_admin' AND u.status = 'active'`,
      );
      return rows.map((r) => r.id);
    });
    await this.notifications.notify(
      ids.map((userId) => ({ organisationId, userId, kind: 'update' as const, title, body })),
    );
  }

  /** Everything the Updates page shows. Reading it also follows a running update. */
  async view(s: ActiveSession): Promise<UpdatesView> {
    await this.syncRun(s.organisationId);
    const current = currentVersion();
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{
        latest_version: string | null;
        changelog: ChangelogEntry[];
        checked_at: Date | null;
        check_error: string | null;
      }>('SELECT latest_version, changelog, checked_at, check_error FROM update_checks');
      const check = rows[0];
      const latest = check?.latest_version ?? null;
      const available = latest !== null && compareVersions(latest, current) > 0;
      const run = await this.latestRun(client);
      return {
        currentVersion: current,
        latestVersion: latest,
        updateAvailable: available,
        checkedAt: check?.checked_at?.toISOString() ?? null,
        checkError: check?.check_error ?? null,
        checkEnabled: this.config.updates.check,
        changelog: (check?.changelog ?? []).filter((e) => compareVersions(e.version, current) > 0),
        canRun: await this.files.installed(),
        run: run ? runView(run) : null,
      };
    });
  }

  private async latestRun(client: PoolClient): Promise<RunRow | null> {
    const { rows } = await client.query<RunRow>(`${RUN_SQL} ORDER BY r.requested_at DESC LIMIT 1`);
    return rows[0] ?? null;
  }

  /** Starts the update to the latest version the last check found. */
  async run(s: ActiveSession, version: string): Promise<void> {
    if (!(await this.files.installed())) {
      throw new ServiceUnavailableException(
        'The update service is not set up on this server. Run bash scripts/install.sh --update from its terminal.',
      );
    }
    const current = currentVersion();
    const runId = randomUUID();
    const target = await withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{ latest_version: string | null }>(
        'SELECT latest_version FROM update_checks',
      );
      const latest = rows[0]?.latest_version ?? null;
      if (!latest || compareVersions(latest, current) <= 0) {
        throw new ConflictException('There is no newer version to install. Check again first.');
      }
      if (latest !== version) {
        throw new ConflictException(
          `A newer version (${latest}) was found since you opened this page. Read what changed and confirm again.`,
        );
      }
      try {
        await client.query(
          `INSERT INTO update_runs (id, organisation_id, from_version, to_version, requested_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [runId, s.organisationId, current, latest, s.userId],
        );
      } catch (error) {
        // The database allows one active run per organisation, so two clicks can't both start.
        if ((error as { code?: string }).code === '23505') {
          throw new ConflictException('An update is already running.');
        }
        throw error;
      }
      await recordAudit(client, s.organisationId, {
        action: 'update.requested',
        ...actorOf(s),
        details: { from: current, to: latest },
      });
      return latest;
    });
    try {
      await this.files.request(runId, target);
    } catch {
      await this.finish(s.organisationId, runId, 'failed', {
        step: 'Asking the update service',
        message: 'Could not hand the request to the update service on the server.',
        manual: true,
      });
      throw new ServiceUnavailableException('Could not reach the update service on the server.');
    }
  }

  /** Copies the update service's report into the database, once it ends records it and tells people. */
  private async syncRun(organisationId: string): Promise<void> {
    const run = await withOrganisation(this.pool, organisationId, (c) => this.latestRun(c));
    if (!run || run.state === 'succeeded' || run.state === 'failed') return;
    const status = await this.files.status();
    if (status && status.runId === run.id) {
      if (status.state === 'succeeded' || status.state === 'failed') {
        await this.finish(organisationId, run.id, status.state, status);
        return;
      }
      // Still going: the service reports every step, so long silence means it died.
      const quiet =
        Date.now() - (status.updatedAt ? status.updatedAt * 1000 : run.requested_at.getTime());
      if (quiet > STALLED_MS) {
        await this.finish(organisationId, run.id, 'failed', {
          step: status.step,
          message:
            'The update service stopped reporting (the server may have restarted during the update). Check the server (docker compose ps) before trying again.',
          manual: true,
        });
        return;
      }
      if (status.step !== run.step || status.state !== run.state) {
        await withOrganisation(this.pool, organisationId, (c) =>
          c.query(
            `UPDATE update_runs SET state = $2, step = $3, message = $4
             WHERE id = $1 AND state IN ('requested', 'running')`,
            [run.id, status.state, status.step, status.message],
          ),
        );
      }
      return;
    }
    const age = Date.now() - run.requested_at.getTime();
    if (run.state === 'requested' && age > NO_ANSWER_MS) {
      // Take the request back so it cannot start later when the service wakes up.
      await this.files.withdraw().catch(() => undefined);
      await this.finish(organisationId, run.id, 'failed', {
        step: 'Waiting for the update service',
        message:
          'The update service on the server did not start the update. Check that it is running (systemctl status supportmain-updater.path) or run bash scripts/install.sh --update from the server.',
        manual: true,
      });
    } else if (age > STALLED_MS) {
      await this.finish(organisationId, run.id, 'failed', {
        step: run.step,
        message: 'The update stopped reporting. Check the server before trying again.',
        manual: true,
      });
    }
  }

  private async finish(
    organisationId: string,
    runId: string,
    state: 'succeeded' | 'failed',
    result: { step: string; message: string; manual: boolean },
  ): Promise<void> {
    const row = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ to_version: string; requested_by: string | null }>(
        `UPDATE update_runs SET state = $2, step = $3, message = $4, manual = $5, finished_at = now()
         WHERE id = $1 AND state IN ('requested', 'running')
         RETURNING to_version, requested_by`,
        [runId, state, result.step, result.message, result.manual],
      );
      if (!rows[0]) return null;
      await recordAudit(client, organisationId, {
        action: state === 'succeeded' ? 'update.succeeded' : 'update.failed',
        details: { to: rows[0].to_version, step: result.step, manual: result.manual },
      });
      return rows[0];
    });
    if (!row) return;
    await this.tellSuperAdmins(
      organisationId,
      state === 'succeeded'
        ? `SupportMain updated to ${row.to_version}`
        : `The update to ${row.to_version} failed`,
      state === 'succeeded' ? 'The update finished.' : result.message.slice(0, 300),
    );
  }
}
