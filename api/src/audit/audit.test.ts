import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AuditPage } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { hashPassword } from '../auth/passwords';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { recordAudit } from './audit';

describe.skipIf(!testDatabaseUrl)('audit log', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function as(name: string): Promise<string> {
    const value = await withOrganisation(db.appPool, ORG, (client) =>
      createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
    );
    return `${SESSION_COOKIE}=${value}`;
  }

  const send = (method: string, path: string, cookie: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  async function audit(cookie: string, query = ''): Promise<AuditPage> {
    const res = await send('GET', `/admin/audit${query}`, cookie);
    expect(res.status).toBe(200);
    return (await res.json()) as AuditPage;
  }

  async function lastEvent(action: string) {
    const { rows } = await db.pool.query(
      'SELECT * FROM audit_events WHERE action = $1 ORDER BY occurred_at DESC LIMIT 1',
      [action],
    );
    return rows[0];
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
    }
    await db.pool.query("UPDATE users SET password_hash = $1 WHERE email = 'anika@example.com'", [
      await hashPassword('anikas-password-1'),
    ]);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('is append-only: the app can add entries but never change or delete them', async () => {
    await withOrganisation(db.appPool, ORG, async (client) => {
      await recordAudit(client, ORG, { action: 'sign_out', actorUserId: users.get('anika') });
      await client.query('SAVEPOINT s');
      await expect(client.query("UPDATE audit_events SET action = 'x'")).rejects.toThrow(
        /permission denied/,
      );
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(client.query('DELETE FROM audit_events')).rejects.toThrow(/permission denied/);
    });
  });

  it('records sign-ins that work and fail, with the reason but never the password', async () => {
    const login = (email: string, password: string) =>
      fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Audit test' },
        body: JSON.stringify({ email, password }),
      });
    await login('anika@example.com', 'wrong-password-1');
    await login('nobody@example.com', 'whatever-1234');
    await login('anika@example.com', 'anikas-password-1');
    const { rows } = await db.pool.query(
      "SELECT action, actor_user_id, details, user_agent FROM audit_events WHERE action LIKE 'sign_in.%' ORDER BY occurred_at",
    );
    expect(rows.map((r) => [r.action, r.details.reason ?? null])).toEqual([
      ['sign_in.failed', 'wrong_password'],
      ['sign_in.failed', 'unknown_email'],
      ['sign_in.succeeded', null],
    ]);
    expect(rows[1].details.email).toBe('nobody@example.com');
    expect(rows[2].actor_user_id).toBe(users.get('anika'));
    expect(rows[2].user_agent).toBe('Audit test');
    expect(JSON.stringify(rows)).not.toContain('password-1');
  });

  it('records permission changes, with who did it and to whom', async () => {
    const admin = await as('admin');
    const path = `/admin/tree/${nodes.get('Service Desk')}/roles`;
    // One place at a time: Johan leaves Field Services first.
    await send(
      'DELETE',
      `/admin/tree/${nodes.get('Field Services')}/members/${users.get('johan')}`,
      admin,
    );
    await send('POST', path, admin, { userId: users.get('johan'), role: 'coordinator' });
    const event = await lastEvent('role.granted');
    expect(event).toMatchObject({
      actor_user_id: users.get('admin'),
      target_type: 'user',
      target_id: users.get('johan'),
      details: { role: 'coordinator', nodeName: 'Service Desk' },
    });
  });

  it('records viewing as someone, and what was looked at meanwhile, under the real admin', async () => {
    const admin = await as('admin');
    await send('POST', '/view-as', admin, { userId: users.get('lerato') });
    expect(await lastEvent('view_as.started')).toMatchObject({
      actor_user_id: users.get('admin'),
      target_id: users.get('lerato'),
    });
    await send('GET', '/admin/people', admin);
    expect(await lastEvent('people.viewed')).toMatchObject({
      actor_user_id: users.get('lerato'),
      real_actor_user_id: users.get('admin'),
    });
    await send('POST', '/view-as/stop', admin);
    expect(await lastEvent('view_as.stopped')).toMatchObject({
      actor_user_id: users.get('admin'),
      target_id: users.get('lerato'),
    });
  });

  it('records every look at the people list', async () => {
    const zanele = await as('zanele');
    for (let i = 0; i < 4; i += 1) await send('GET', '/admin/people', zanele);
    const { rows } = await db.pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'people.viewed' AND actor_user_id = $1",
      [users.get('zanele')],
    );
    expect(rows[0].n).toBe(4);
  });

  it('records the departments and teams screen under its own name', async () => {
    await send('GET', '/admin/people?screen=teams', await as('zanele'));
    const { rows } = await db.pool.query(
      'SELECT action FROM audit_events WHERE actor_user_id = $1 ORDER BY occurred_at DESC LIMIT 1',
      [users.get('zanele')],
    );
    expect(rows[0].action).toBe('teams.viewed');
  });

  it('shows managers their own branch in full, and masks deleted people', async () => {
    expect((await send('GET', '/admin/audit', await as('anika'))).status).toBe(403);
    await db.pool.query(
      `INSERT INTO audit_events (organisation_id, action, actor_user_id, target_type, target_id,
                                 details, ip_address)
       VALUES ($1, 'user.invited', $2, 'user', $3, '{"email": "johan@example.com"}', '10.1.2.3'),
              ($1, 'user.invited', $2, 'user', $4, '{"email": "zanele@example.com"}', '10.1.2.4')`,
      [ORG, users.get('admin'), users.get('johan'), users.get('zanele')],
    );
    const lerato = await audit(await as('lerato'), '?actions=user.invited');
    // Johan works in Support (a coordinator of Service Desk); Zanele works in Projects.
    expect(lerato.entries.map((e) => e.target?.name)).toEqual(['Johan Botha']);
    expect(lerato.entries[0]!.details).toEqual({ email: 'johan@example.com' });
    expect(lerato.entries[0]!.ipAddress).toBe('10.1.2.3');
    // Once Zanele is deleted, her address is masked even for super admins.
    await db.pool.query("UPDATE users SET status = 'deleted' WHERE id = $1", [users.get('zanele')]);
    const admin = await audit(await as('admin'), '?actions=user.invited');
    expect(admin.entries.map((e) => e.details.email)).toEqual(
      expect.arrayContaining(['johan@example.com', 'z•••@example.com']),
    );
    await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [users.get('zanele')]);
  });

  it('records a view from the Home panel at most once an hour', async () => {
    const count = async () =>
      Number(
        (
          await db.pool.query(
            "SELECT count(*) FROM audit_events WHERE action = 'audit.viewed' AND actor_user_id = $1",
            [users.get('admin')],
          )
        ).rows[0].count,
      );
    const cookie = await as('admin');
    await audit(cookie, '?home=true');
    const afterFirst = await count();
    await audit(cookie, '?home=true');
    await audit(cookie, '?home=true');
    expect(await count()).toBe(afterFirst);
    // The full log page still records every visit.
    await audit(cookie);
    expect(await count()).toBe(afterFirst + 1);
  });

  it('shows the log to super admins, newest first, with names', async () => {
    const page = await audit(await as('admin'));
    expect(page.entries[0]!.action).toBe('audit.viewed');
    const grant = page.entries.find((e) => e.action === 'role.granted')!;
    expect(grant.actor?.displayName).toBe('Ada Admin');
    expect(grant.target?.name).toBe('Johan Botha');
    const times = page.entries.map((e) => e.occurredAt);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it('filters by group and by person, and pages through older entries', async () => {
    const admin = await as('admin');
    const signIns = await audit(admin, '?group=sign_in');
    expect(signIns.entries.every((e) => /^sign_|^session/.test(e.action))).toBe(true);
    expect(signIns.entries.length).toBeGreaterThan(0);
    const johan = await audit(admin, `?person=${users.get('johan')}`);
    expect(johan.entries.map((e) => e.action)).toContain('role.granted');
    expect(johan.entries.every((e) => e.action !== 'audit.viewed')).toBe(true);

    await withOrganisation(db.appPool, ORG, async (client) => {
      for (let i = 0; i < 60; i += 1) await recordAudit(client, ORG, { action: 'mfa.verified' });
    });
    const first = await audit(admin, '?group=mfa');
    expect(first.entries).toHaveLength(50);
    expect(first.next).not.toBeNull();
    const second = await audit(admin, `?group=mfa&before=${encodeURIComponent(first.next!)}`);
    expect(second.entries.length).toBeGreaterThanOrEqual(10);
    const ids = new Set(first.entries.map((e) => e.id));
    expect(second.entries.some((e) => ids.has(e.id))).toBe(false);

    // Typed filters: exact actions, and part of a name or address.
    const roles = await audit(admin, '?actions=role.granted,role.revoked');
    expect(roles.entries.map((e) => e.action)).toEqual(['role.granted']);
    const jo = await audit(admin, '?personText=ohan');
    expect(jo.entries.some((e) => e.target?.name === 'Johan Botha')).toBe(true);
    const tried = await audit(admin, '?personText=NOBODY%40');
    expect(tried.entries.map((e) => e.details.email)).toContain('nobody@example.com');
    expect((await audit(admin, '?personText=zzzz')).entries).toEqual([]);
    expect((await audit(admin, '?personText=%25')).entries).toEqual([]);

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(
      new Date(),
    );
    expect((await audit(admin, `?from=${today}&to=${today}`)).entries.length).toBeGreaterThan(0);
    expect((await audit(admin, '?to=2000-01-01')).entries).toEqual([]);
    expect((await send('GET', '/admin/audit?group=nonsense', admin)).status).toBe(400);
  });
  // Last, because a second organisation turns off single-organisation sign-in.
  it("keeps each organisation's log to itself", async () => {
    const other = (
      await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id")
    ).rows[0].id as string;
    await withOrganisation(db.appPool, other, (client) =>
      recordAudit(client, other, { action: 'setup.completed' }),
    );
    await withOrganisation(db.appPool, ORG, async (client) => {
      const { rows } = await client.query(
        'SELECT count(*)::int AS n FROM audit_events WHERE organisation_id <> $1',
        [ORG],
      );
      expect(rows[0].n).toBe(0);
    });
    await withOrganisation(db.appPool, ORG, async (client) => {
      await client.query('SAVEPOINT s');
      await expect(recordAudit(client, other, { action: 'sign_out' })).rejects.toThrow(
        /row-level security/,
      );
      await client.query('ROLLBACK TO SAVEPOINT s');
    });
  });
});
