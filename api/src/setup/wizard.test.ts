import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { WizardCheckResult, WizardView } from '@supportmain/shared';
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
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = '66666666-7777-8888-9999-000000000000';
const NEW_CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SECRET = 'wizard-secret-value-123';

describe.skipIf(!testDatabaseUrl)('setup wizard', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let dir: string;
  let proxy: Server;
  let proxyStatus = 200;
  const proxyCalls: string[] = [];
  const users = new Map<string, string>();
  const cookies = new Map<string, string>();

  const config = (adminUrl: string) =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      MS_TENANT_ID: TENANT,
      MS_CLIENT_ID: CLIENT,
      MS_CLIENT_SECRET: 'env-secret-value',
      CADDY_ADMIN_SOCKET: adminUrl,
      CERTS_DIR: dir,
      CERTS_PROXY_DIR: '/certs',
    });

  async function send(who: string, method: string, path: string, body?: unknown) {
    if (!cookies.has(who)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(
          client,
          ORG,
          users.get(who)!,
          loadConfig({
            APP_TIME_ZONE: 'Africa/Johannesburg',
            DATABASE_URL: db.appUrl,
            DESK_HOST: 'a.example.com',
            PORTAL_HOST: 'b.example.com',
            KB_HOST: 'c.example.com',
            MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
          }).session,
          {},
          'password',
          true,
        ),
      );
      cookies.set(who, `${SESSION_COOKIE}=${value}`);
    }
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: cookies.get(who)!,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(join(tmpdir(), 'supportmain-certs-'));
    proxy = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        proxyCalls.push(`${req.method} ${req.url} ${req.headers['content-type']}\n${body}`);
        res.statusCode = proxyStatus;
        res.end(proxyStatus === 200 ? '' : 'rejected');
      });
    });
    const adminUrl = join(dir, 'admin.sock');
    await new Promise<void>((resolve) => proxy.listen(adminUrl, resolve));
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config(adminUrl))
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    proxy?.close();
    await db?.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it('is for super admins only', async () => {
    expect((await send('anika', 'GET', '/setup-wizard')).status).toBe(403);
    expect((await send('anika', 'PUT', '/setup-wizard/microsoft', {})).status).toBe(403);
    expect((await send('anika', 'POST', '/setup-wizard/site/apply')).status).toBe(403);
  });

  it('starts with every step open and the server’s own addresses and Microsoft app', async () => {
    const view = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
    expect(view.steps).toEqual({ site: 'open', mail: 'open', signin: 'open' });
    expect(view.needsAttention).toBe(true);
    expect(view.site).toMatchObject({
      deskHost: 'desk.example.com',
      tlsMode: 'internal',
      canApply: true,
      pendingApply: false,
    });
    expect(view.microsoft).toMatchObject({ source: 'server', tenantId: TENANT, hasSecret: true });
    expect(view.microsoft.redirectUri).toBe('https://desk.example.com/api/auth/microsoft/callback');
  });

  it('tracks steps and dismissal', async () => {
    let view = await ok<WizardView>(
      await send('admin', 'PUT', '/setup-wizard/steps/mail', { state: 'skipped' }),
    );
    expect(view.steps.mail).toBe('skipped');
    expect(
      (await send('admin', 'PUT', '/setup-wizard/steps/nonsense', { state: 'done' })).status,
    ).toBe(400);
    view = await ok(await send('admin', 'PUT', '/setup-wizard/dismissed', { dismissed: true }));
    expect(view).toMatchObject({ dismissed: true, needsAttention: false });
    view = await ok(await send('admin', 'PUT', '/setup-wizard/dismissed', { dismissed: false }));
    expect(view.needsAttention).toBe(true);
    expect(view.complete).toBe(false);
    for (const step of ['site', 'mail', 'signin']) {
      view = await ok(
        await send('admin', 'PUT', `/setup-wizard/steps/${step}`, {
          state: step === 'mail' ? 'skipped' : 'done',
        }),
      );
    }
    // Done or skipped counts: the Setup tab is then hidden.
    expect(view).toMatchObject({ complete: true, needsAttention: false });
    for (const step of ['site', 'mail', 'signin']) {
      await ok(await send('admin', 'PUT', `/setup-wizard/steps/${step}`, { state: 'open' }));
    }
  });

  describe('Microsoft 365 app', () => {
    it('checks the ids and needs a secret the first time', async () => {
      const put = (over: Record<string, unknown>) =>
        send('admin', 'PUT', '/setup-wizard/microsoft', {
          tenantId: TENANT,
          clientId: NEW_CLIENT,
          clientSecret: SECRET,
          signInEnabled: false,
          ...over,
        });
      expect((await put({ tenantId: 'nope' })).status).toBe(400);
      expect((await put({ clientId: 'nope' })).status).toBe(400);
      expect((await put({ clientSecret: undefined })).status).toBe(400);
      expect((await put({ clientSecret: 'x' })).status).toBe(400);
    });

    it('saves the secret encrypted, never sends it back and uses it straight away', async () => {
      const view = await ok<WizardView>(
        await send('admin', 'PUT', '/setup-wizard/microsoft', {
          tenantId: TENANT,
          clientId: NEW_CLIENT,
          clientSecret: SECRET,
          signInEnabled: false,
        }),
      );
      expect(view.microsoft).toMatchObject({
        source: 'app',
        clientId: NEW_CLIENT,
        hasSecret: true,
        signInEnabled: false,
      });
      expect(JSON.stringify(view)).not.toContain(SECRET);
      const row = (await db.pool.query('SELECT client_secret_enc FROM microsoft_settings')).rows[0];
      expect(row.client_secret_enc).toMatch(/^v1\./);
      expect(row.client_secret_enc).not.toContain(SECRET);
      const runtime = app.get<RuntimeSettings>(RUNTIME_SETTINGS);
      expect(await runtime.microsoft()).toMatchObject({
        clientId: NEW_CLIENT,
        clientSecret: SECRET,
        source: 'app',
      });
      const audit = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'setup.microsoft_changed'",
      );
      expect(JSON.stringify(audit.rows)).not.toContain(SECRET);
    });

    it('offers Microsoft sign-in only while it is switched on (passwords always work)', async () => {
      const options = async () =>
        (await (await fetch(`${base}/auth/options`)).json()) as { microsoft: boolean };
      expect(await options()).toEqual({ microsoft: false });
      await ok(
        await send('admin', 'PUT', '/setup-wizard/microsoft', {
          tenantId: TENANT,
          clientId: NEW_CLIENT,
          signInEnabled: true,
        }),
      );
      expect(await options()).toEqual({ microsoft: true });
    });

    it('keeps the saved secret when none is typed again', async () => {
      await ok(
        await send('admin', 'PUT', '/setup-wizard/microsoft', {
          tenantId: TENANT,
          clientId: NEW_CLIENT,
          signInEnabled: false,
        }),
      );
      // Changing the app without its secret is refused (the old secret belongs to the old app).
      expect(
        (
          await send('admin', 'PUT', '/setup-wizard/microsoft', {
            tenantId: TENANT,
            clientId: CLIENT,
            signInEnabled: false,
          })
        ).status,
      ).toBe(400);
      const runtime = app.get<RuntimeSettings>(RUNTIME_SETTINGS);
      expect((await runtime.microsoft())?.clientSecret).toBe(SECRET);
    });

    it('says when Microsoft refuses the details', async () => {
      const result = await ok<WizardCheckResult>(
        await send('admin', 'POST', '/setup-wizard/microsoft/test'),
      );
      // No network access to Microsoft in tests (or a refusal): either way, not ok.
      expect(result.ok).toBe(false);
      expect(result.message.length).toBeGreaterThan(5);
    });
  });

  describe('site address and certificates', () => {
    const site = (over: Record<string, unknown> = {}) => ({
      deskHost: 'desk.example.org',
      portalHost: 'help.example.org',
      kbHost: 'kb.example.org',
      tlsMode: 'internal',
      ...over,
    });

    it('checks the addresses and the certificate choice', async () => {
      const put = (over: Record<string, unknown>) =>
        send('admin', 'PUT', '/setup-wizard/site', site(over));
      expect((await put({ deskHost: 'https://desk.example.org' })).status).toBe(400);
      expect((await put({ deskHost: 'x\n}' })).status).toBe(400);
      expect((await put({ portalHost: 'desk.example.org' })).status).toBe(400);
      expect((await put({ tlsMode: 'dns' })).status).toBe(400);
      expect(
        (await put({ tlsMode: 'dns', dnsProvider: 'cloudflare', dnsToken: 'bad token }' })).status,
      ).toBe(400);
      expect((await put({ tlsMode: 'custom' })).status).toBe(400);
    });

    it('saves, then applies to the web server and records the result', async () => {
      let view = await ok<WizardView>(await send('admin', 'PUT', '/setup-wizard/site', site()));
      expect(view.site).toMatchObject({ deskHost: 'desk.example.org', pendingApply: true });
      // Saved but not applied: nothing else uses the new address yet.
      const runtime = app.get<RuntimeSettings>(RUNTIME_SETTINGS);
      expect((await runtime.site()).desk).toBe('desk.example.com');
      // The sign-in address follows the new desk address straight away.
      expect(view.microsoft.redirectUri).toContain('desk.example.org');
      const result = await ok<WizardCheckResult>(
        await send('admin', 'POST', '/setup-wizard/site/apply'),
      );
      expect(result.ok).toBe(true);
      expect((await runtime.site()).desk).toBe('desk.example.org');
      expect(await readFile(join(dir, 'Caddyfile'), 'utf8')).toContain('desk.example.org {');
      expect(proxyCalls[0]).toContain('POST /load text/caddyfile');
      expect(proxyCalls[0]).toContain('desk.example.org {');
      view = await ok(await send('admin', 'GET', '/setup-wizard'));
      expect(view.site).toMatchObject({ pendingApply: false, lastError: null });
    });

    it('reports it when the web server refuses, and stays pending', async () => {
      await ok(await send('admin', 'PUT', '/setup-wizard/site', site({ tlsMode: 'acme' })));
      proxyStatus = 400;
      const result = await ok<WizardCheckResult>(
        await send('admin', 'POST', '/setup-wizard/site/apply'),
      );
      proxyStatus = 200;
      expect(result.ok).toBe(false);
      expect(result.message).toContain('rejected');
      const view = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
      expect(view.site.pendingApply).toBe(true);
      expect(view.site.lastError).toContain('rejected');
    });

    it('keeps the DNS token encrypted and out of every answer', async () => {
      const token = 'abcdefghijklmnopqrstuvwxyz_0123456789-AB';
      const view = await ok<WizardView>(
        await send(
          'admin',
          'PUT',
          '/setup-wizard/site',
          site({ tlsMode: 'dns', dnsProvider: 'cloudflare', dnsToken: token }),
        ),
      );
      expect(view.site).toMatchObject({ hasDnsToken: true, dnsProvider: 'cloudflare' });
      expect(JSON.stringify(view)).not.toContain(token);
      expect(
        (await db.pool.query('SELECT dns_token_enc FROM site_settings')).rows[0].dns_token_enc,
      ).not.toContain(token);
      // Saved again with no token typed: the saved one is kept and used.
      await ok(
        await send(
          'admin',
          'PUT',
          '/setup-wizard/site',
          site({ tlsMode: 'dns', dnsProvider: 'cloudflare' }),
        ),
      );
      await ok(await send('admin', 'POST', '/setup-wizard/site/apply'));
      expect(proxyCalls.at(-1)).toContain(`dns cloudflare ${token}`);
    });

    it('stores an uploaded certificate, hands the proxy its files and never sends the key back', async () => {
      const k = join(dir, 'k.pem');
      const c = join(dir, 'c.pem');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          k,
          '-out',
          c,
          '-days',
          '30',
          '-subj',
          '/CN=desk.example.org',
          '-addext',
          'subjectAltName=DNS:*.example.org',
        ],
        { stdio: 'ignore' },
      );
      const cert = await readFile(c, 'utf8');
      const key = await readFile(k, 'utf8');
      expect(
        (
          await send('admin', 'POST', '/setup-wizard/site/certificate', {
            certificate: cert,
            privateKey: 'bad',
          })
        ).status,
      ).toBe(400);
      const view = await ok<WizardView>(
        await send('admin', 'POST', '/setup-wizard/site/certificate', {
          certificate: cert,
          privateKey: key,
        }),
      );
      expect(view.site.certificate?.names).toEqual(['*.example.org']);
      expect(JSON.stringify(view)).not.toContain('PRIVATE KEY');
      await ok(await send('admin', 'PUT', '/setup-wizard/site', site({ tlsMode: 'custom' })));
      await ok(await send('admin', 'POST', '/setup-wizard/site/apply'));
      expect(proxyCalls.at(-1)).toContain('tls /certs/site.crt /certs/site.key');
      expect(await readFile(join(dir, 'site.key'), 'utf8')).toContain('PRIVATE KEY');
      // A certificate that no longer covers the addresses is refused.
      expect(
        (
          await send(
            'admin',
            'PUT',
            '/setup-wizard/site',
            site({
              tlsMode: 'custom',
              deskHost: 'desk.other.net',
              portalHost: 'p.other.net',
              kbHost: 'k.other.net',
            }),
          )
        ).status,
      ).toBe(400);
    });
  });

  it('keeps each organisation’s rows to itself', async () => {
    const other = '00000000-0000-4000-8000-0000000000aa';
    await db.pool.query(
      "INSERT INTO organisations (id, name, slug, time_zone) VALUES ($1, 'Other', 'other', 'UTC')",
      [other],
    );
    await withOrganisation(db.appPool, other, async (client) => {
      for (const table of ['microsoft_settings', 'site_settings', 'setup_wizard']) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
    });
  });
});
