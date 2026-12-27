import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import type { AccessSummary } from './permissions';

describe.skipIf(!testDatabaseUrl)('permission checks in the API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });
  const nodes = new Map<string, string>();

  /** A signed-in, MFA-complete session cookie for a demo person. */
  async function cookieFor(email: string, mfaVerified = true): Promise<string> {
    const value = await withOrganisation(db.appPool, DEMO_ORGANISATION_ID, async (client) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
        email,
      ]);
      return createSession(
        client,
        DEMO_ORGANISATION_ID,
        rows[0]!.id,
        config().session,
        {},
        'password',
        mfaVerified,
      );
    });
    return `${SESSION_COOKIE}=${value}`;
  }

  const get = (path: string, cookie: string) => fetch(`${base}${path}`, { headers: { cookie } });

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    const { rows } = await db.pool.query<{ id: string; name: string }>(
      'SELECT id, name FROM tree_nodes',
    );
    for (const row of rows) nodes.set(row.name, row.id);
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

  it('shows a lead the people in the teams below them', async () => {
    // Sipho and Thabo hold roles there, so Anika is the team's only member.
    const lerato = await cookieFor('lerato@example.com'); // lead of Support
    const res = await get(`/tree/${nodes.get('Service Desk')}/members`, lerato);
    expect(res.status).toBe(200);
    const emails = ((await res.json()) as { email: string }[]).map((m) => m.email).sort();
    expect(emails).toEqual(['anika@example.com']);
  });

  it('refuses a lead outside their branch, a coordinator and an agent', async () => {
    const serviceDesk = `/tree/${nodes.get('Service Desk')}/members`;
    expect((await get(serviceDesk, await cookieFor('zanele@example.com'))).status).toBe(403);
    expect((await get(serviceDesk, await cookieFor('sipho@example.com'))).status).toBe(403);
    expect((await get(serviceDesk, await cookieFor('anika@example.com'))).status).toBe(403);
  });

  it("lets a team lead see their own team's work, but not manage its people", async () => {
    const thabo = await cookieFor('thabo@example.com'); // team lead of Service Desk
    const summary = (await (await get('/access/me', thabo)).json()) as AccessSummary;
    expect(summary.nodes).toEqual({
      [nodes.get('Service Desk')!]: ['reports.view', 'tickets.assign', 'tickets.work'],
    });
    expect((await get(`/tree/${nodes.get('Service Desk')}/members`, thabo)).status).toBe(403);
  });

  it('lets the super admin in everywhere', async () => {
    const admin = await cookieFor('admin@example.com');
    for (const id of nodes.values()) {
      expect((await get(`/tree/${id}/members`, admin)).status).toBe(200);
    }
  });

  it('gives the same answer for a node that does not exist or is not a node ID', async () => {
    const admin = await cookieFor('admin@example.com');
    expect((await get('/tree/00000000-0000-4000-8000-000000000001/members', admin)).status).toBe(
      403,
    );
    expect((await get('/tree/not-a-node/members', admin)).status).toBe(403);
  });

  it('requires sign-in and finished MFA before any permission check', async () => {
    const path = `/tree/${nodes.get('Support')}/members`;
    expect((await fetch(`${base}${path}`)).status).toBe(401);
    expect((await get(path, await cookieFor('admin@example.com', false))).status).toBe(403);
  });

  it("tells each person what they may do, for the web app's menus", async () => {
    const res = await get('/access/me', await cookieFor('sipho@example.com'));
    const summary = (await res.json()) as AccessSummary;
    expect(summary).toEqual({
      globalAdmin: false,
      cLevel: false,
      coordinator: true,
      projects: true,
      markSpam: true,
      financeView: false,
      financeEdit: false,
      manageCustomers: true,
      teamAccess: { open: [], edit: [] },
      kinds: { open: ['service', 'project'], edit: ['service', 'project'] },
      nodes: {
        [nodes.get('Service Desk')!]: ['tickets.assign', 'tickets.work', 'responses.manage'],
      },
    });
  });

  it('lets a super admin view as someone else, read-only, and stop again', async () => {
    const admin = await cookieFor('admin@example.com');
    const post = (path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie: admin, 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    const users = await db.pool.query<{ id: string; email: string }>('SELECT id, email FROM users');
    const id = (email: string) => users.rows.find((u) => u.email === email)!.id;

    expect((await post('/view-as', { userId: id('lerato@example.com') })).status).toBe(204);
    const me = (await (await get('/auth/me', admin)).json()) as {
      user: { email: string };
      viewingAs?: { realUser: { email: string } };
    };
    expect(me.user.email).toBe('lerato@example.com');
    expect(me.viewingAs?.realUser.email).toBe('admin@example.com');
    // Sees what Lerato sees...
    const summary = (await (await get('/access/me', admin)).json()) as AccessSummary;
    expect(summary.globalAdmin).toBe(false);
    expect(summary.nodes[nodes.get('Service Desk')!]).toContain('people.manage');
    expect((await get(`/tree/${nodes.get('Projects')}/members`, admin)).status).toBe(403);
    // ...but can change nothing, not even what Lerato could.
    const change = await post('/admin/tree', {
      parentId: nodes.get('Service Desk'),
      kind: 'team',
      name: 'Nope',
    });
    expect(change.status).toBe(403);
    expect(((await change.json()) as { message: string }).message).toMatch(/read-only/);
    expect((await post('/view-as', { userId: id('anika@example.com') })).status).toBe(403);
    expect((await post('/auth/mfa/recovery-codes')).status).toBe(403);

    expect((await post('/view-as/stop')).status).toBe(204);
    const back = (await (await get('/auth/me', admin)).json()) as { user: { email: string } };
    expect(back.user.email).toBe('admin@example.com');
  });

  it('lets only a super admin view as someone else', async () => {
    const lerato = await cookieFor('lerato@example.com');
    const { rows } = await db.pool.query("SELECT id FROM users WHERE email = 'anika@example.com'");
    const res = await fetch(`${base}/view-as`, {
      method: 'POST',
      headers: { cookie: lerato, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: rows[0].id }),
    });
    expect(res.status).toBe(403);
  });

  it('lists the tree for any signed-in person', async () => {
    const res = await get('/tree', await cookieFor('thabo@example.com'));
    expect(res.status).toBe(200);
    expect(((await res.json()) as unknown[]).length).toBe(5);
  });
});
