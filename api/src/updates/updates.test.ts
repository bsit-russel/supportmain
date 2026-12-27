import 'reflect-metadata';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { UpdatesView } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { compareVersions, parseChangelog } from './changelog';
import { RELEASE_SOURCE, type ReleaseSource } from './release-source';
import { UpdatesService } from './updates.service';
import { currentVersion } from './version';

describe('changelog and versions', () => {
  it('compares versions numerically', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('0.9.0', '1.0.0')).toBeLessThan(0);
  });

  it('reads versions, bullets and actions, newest first, and ignores the rest', () => {
    const entries = parseChangelog(`# Changelog
intro text

## [0.2.0] - 2026-12-30
- Faster ticket list
* Action: Re-save the SLA settings once
random line
## v0.3.0
- New thing
## not a version
- ignored
`);
    expect(entries.map((e) => e.version)).toEqual(['0.3.0', '0.2.0']);
    expect(entries[1]).toEqual({
      version: '0.2.0',
      date: '2026-12-30',
      notes: ['Faster ticket list'],
      actions: ['Re-save the SLA settings once'],
    });
    expect(entries[0]!.date).toBeNull();
  });

  it('reports the installed version from the VERSION file', () => {
    expect(currentVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe.skipIf(!testDatabaseUrl)('software updates API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let dir: string;
  const users = new Map<string, string>();
  const release = { version: '99.0.0', fail: false };
  const source: ReleaseSource = {
    latest: async () => {
      if (release.fail) throw new Error('GitHub answered 500.');
      return {
        version: release.version,
        changelog: [
          {
            version: '99.0.0',
            date: '2027-01-02',
            notes: ['Big change'],
            actions: ['Recalculate'],
          },
          { version: '0.0.1', date: null, notes: ['Old news'], actions: [] },
        ],
      };
    },
  };

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      UPDATER_DIR: dir,
    });

  async function as(name: string): Promise<string> {
    const value = await withOrganisation(db.appPool, ORG, (client) =>
      createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
    );
    return `${SESSION_COOKIE}=${value}`;
  }
  const call = (method: string, path: string, cookie: string, body?: unknown) =>
    fetch(`${base}/updates${path}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'updater-'));
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    // Someone in C-level (no node), to prove it gives no access to updates.
    await db.pool.query(
      "INSERT INTO role_grants (organisation_id, user_id, node_id, role) VALUES ($1, $2, NULL, 'c_level')",
      [ORG, users.get('anika')],
    );
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .overrideProvider(RELEASE_SOURCE)
      .useValue(source)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it('is for super admins only: not leads, not even C-level', async () => {
    expect((await call('GET', '', await as('admin'))).status).toBe(200);
    for (const who of ['lerato', 'anika', 'sipho']) {
      const cookie = await as(who);
      expect((await call('GET', '', cookie)).status, who).toBe(403);
      expect((await call('POST', '/check', cookie)).status, who).toBe(403);
      expect((await call('POST', '/run', cookie, { version: '99.0.0' })).status, who).toBe(403);
    }
  });

  it('checks for a newer release, shows only newer notes, and tells the super admins once', async () => {
    const admin = await as('admin');
    const res = await call('POST', '/check', admin);
    expect(res.status).toBe(200);
    const view = (await res.json()) as UpdatesView;
    expect(view.latestVersion).toBe('99.0.0');
    expect(view.updateAvailable).toBe(true);
    expect(view.changelog.map((e) => e.version)).toEqual(['99.0.0']);
    expect(view.canRun).toBe(false);
    await call('POST', '/check', admin);
    const { rows } = await db.pool.query("SELECT user_id FROM notifications WHERE kind = 'update'");
    expect(rows.map((r) => r.user_id)).toEqual([users.get('admin')]);
  });

  it('keeps the last good answer when a check fails, and says why', async () => {
    release.fail = true;
    const view = (await (await call('POST', '/check', await as('admin'))).json()) as UpdatesView;
    release.fail = false;
    expect(view.checkError).toBe('GitHub answered 500.');
    expect(view.latestVersion).toBe('99.0.0');
  });

  it('will not run without the host service, then hands over a request and follows it', async () => {
    const admin = await as('admin');
    expect((await call('POST', '/run', admin, { version: '99.0.0' })).status).toBe(503);

    await mkdir(join(dir, 'out'), { recursive: true });
    await writeFile(join(dir, 'out', 'installed'), '');
    // A version other than the newest found is refused (it changed since the page was opened).
    expect((await call('POST', '/run', admin, { version: '98.0.0' })).status).toBe(409);
    const started = await call('POST', '/run', admin, { version: '99.0.0' });
    expect(started.status).toBe(202);
    const request = JSON.parse(await readFile(join(dir, 'in', 'request.json'), 'utf8')) as {
      runId: string;
      version: string;
    };
    expect(request.version).toBe('99.0.0');
    // A second one while it is running is refused.
    expect((await call('POST', '/run', admin, { version: '99.0.0' })).status).toBe(409);

    const runId = request.runId;
    await writeFile(
      join(dir, 'out', 'status.json'),
      JSON.stringify({ runId: 'someone-elses', state: 'succeeded', step: 'x', message: 'x' }),
    );
    let view = (await (await call('GET', '', admin)).json()) as UpdatesView;
    expect(view.run?.state).toBe('requested');

    await writeFile(
      join(dir, 'out', 'status.json'),
      JSON.stringify({ runId, state: 'running', step: 'Building', message: '' }),
    );
    view = (await (await call('GET', '', admin)).json()) as UpdatesView;
    expect(view.run).toMatchObject({ state: 'running', step: 'Building' });

    await writeFile(
      join(dir, 'out', 'status.json'),
      JSON.stringify({
        runId,
        state: 'failed',
        step: 'Starting',
        message: 'Migration broke',
        manual: true,
      }),
    );
    view = (await (await call('GET', '', admin)).json()) as UpdatesView;
    expect(view.run).toMatchObject({ state: 'failed', manual: true, message: 'Migration broke' });
    expect(view.run?.requestedBy).toBe('Ada Admin');
    const audit = await db.pool.query(
      "SELECT action FROM audit_events WHERE action LIKE 'update.%' ORDER BY occurred_at",
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'update.checked',
      'update.checked',
      'update.checked',
      'update.requested',
      'update.failed',
    ]);
    const bell = await db.pool.query(
      "SELECT title FROM notifications WHERE kind = 'update' ORDER BY created_at",
    );
    expect(bell.rows.at(-1)!.title).toBe('The update to 99.0.0 failed');
  });

  it('calls a run failed when the service goes silent, and does not reopen a finished one', async () => {
    const admin = await as('admin');
    await db.pool.query("UPDATE update_runs SET state = 'failed', finished_at = now()");
    const { rows } = await db.pool.query(
      `INSERT INTO update_runs (organisation_id, from_version, to_version) VALUES ($1, '0.1.0', '99.0.0')
       RETURNING id`,
      [ORG],
    );
    const old = Math.floor(Date.now() / 1000) - 3 * 3600;
    await writeFile(
      join(dir, 'out', 'status.json'),
      JSON.stringify({
        runId: rows[0].id,
        state: 'running',
        step: 'Building',
        message: '',
        updatedAt: old,
      }),
    );
    const view = (await (await call('GET', '', admin)).json()) as UpdatesView;
    expect(view.run).toMatchObject({ state: 'failed', manual: true });
    // A late progress report cannot bring it back.
    await app.get(UpdatesService).tick();
    const after = await db.pool.query('SELECT state FROM update_runs WHERE id = $1', [rows[0].id]);
    expect(after.rows[0].state).toBe('failed');
  });

  it('calls a request the host service never picked up failed', async () => {
    await db.pool.query(
      `INSERT INTO update_runs (organisation_id, from_version, to_version, requested_at)
       VALUES ($1, '0.1.0', '99.0.0', now() - interval '10 minutes')`,
      [ORG],
    );
    await app.get(UpdatesService).tick();
    const { rows } = await db.pool.query(
      'SELECT state, manual FROM update_runs ORDER BY requested_at DESC LIMIT 1',
    );
    expect(rows[0]).toEqual({ state: 'failed', manual: true });
  });

  it('keeps each organisation’s rows to itself', async () => {
    const other = '00000000-0000-4000-8000-0000000000bb';
    await db.pool.query(
      "INSERT INTO organisations (id, name, slug, time_zone) VALUES ($1, 'Other', 'other', 'UTC')",
      [other],
    );
    await withOrganisation(db.appPool, other, async (client) => {
      for (const table of ['update_checks', 'update_runs']) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
    });
  });
});
