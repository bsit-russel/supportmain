import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  MailSettingsView,
  MessageView,
  TicketView,
  WizardCheckResult,
  WizardView,
} from '@supportmain/shared';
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
import { FakeGmail } from '../mail/fake-gmail';
import { GOOGLE_ENDPOINTS_TOKEN } from '../mail/google-client';
import { MailService } from '../mail/mail.service';
import { VIRUS_SCANNER } from '../scan/scanner';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';

// Test-only addresses. Nothing in the software itself contains an email address.
const MAILBOX = 'support@example.test';
const CUSTOMER = 'pat@acme.test';
const SECRET = 'google-client-secret-123';

describe.skipIf(!testDatabaseUrl)('Google Workspace mail', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let mail: MailService;
  let runtime: RuntimeSettings;
  const fake = new FakeGmail('app-1234567890.apps.googleusercontent.com', SECRET, MAILBOX);
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();

  // No Microsoft app at all: Google must work on its own.
  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function send(who: string, method: string, path: string, body?: unknown) {
    if (!cookies.has(who)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(client, ORG, users.get(who)!, config().session, {}, 'password', true),
      );
      cookies.set(who, `${SESSION_COOKIE}=${value}`);
    }
    return fetch(`${base}${path}`, {
      method,
      redirect: 'manual',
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
  const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
    (await db.pool.query<T>(text, params)).rows;

  const saveApp = (over: Record<string, unknown> = {}) =>
    send('admin', 'PUT', '/setup-wizard/google', {
      clientId: fake.clientId,
      clientSecret: SECRET,
      ...over,
    });
  /** Walks through the pretend consent screen: connect, "sign in", come back with a code. */
  async function connect(): Promise<string> {
    const { url } = await ok<{ url: string }>(
      await send('admin', 'POST', '/setup-wizard/google/connect'),
    );
    const state = new URL(url).searchParams.get('state')!;
    const res = await send(
      'admin',
      'GET',
      `/google-mail/callback?code=${fake.issueCode()}&state=${encodeURIComponent(state)}`,
    );
    expect(res.status).toBe(302);
    return res.headers.get('location')!;
  }

  beforeAll(async () => {
    await fake.start();
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
    }
    const company = await db.pool.query(
      "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id",
      [ORG],
    );
    await db.pool.query(
      'INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, $3)',
      [ORG, company.rows[0].id, 'acme.test'],
    );
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .overrideProvider(GOOGLE_ENDPOINTS_TOKEN)
      .useValue(fake.endpoints)
      .overrideProvider(VIRUS_SCANNER)
      .useValue({ enabled: false, scan: () => Promise.resolve({ status: 'clean' }) })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    mail = app.get(MailService);
    runtime = app.get<RuntimeSettings>(RUNTIME_SETTINGS);
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
    await fake.stop();
  });

  it('starts on Microsoft 365 with nothing saved, and is for super admins only', async () => {
    expect((await send('anika', 'GET', '/setup-wizard')).status).toBe(403);
    for (const [method, path] of [
      ['PUT', '/setup-wizard/mail-provider'],
      ['PUT', '/setup-wizard/google'],
      ['POST', '/setup-wizard/google/connect'],
      ['POST', '/setup-wizard/google/disconnect'],
      ['POST', '/setup-wizard/google/test'],
      ['GET', '/google-mail/callback'],
    ] as const) {
      expect(
        (await send('anika', method, path, method === 'GET' ? undefined : {})).status,
        path,
      ).toBe(403);
    }
    const view = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
    expect(view.provider).toBe('microsoft');
    expect(view.google).toEqual({
      clientId: '',
      hasSecret: false,
      connectedAddress: null,
      connectedAt: null,
      redirectUri: 'https://desk.example.com/api/google-mail/callback',
    });
  });

  it('checks the app details, saves them encrypted and never gives the secret back', async () => {
    expect((await saveApp({ clientId: 'bad id' })).status).toBe(400);
    expect((await saveApp({ clientSecret: undefined })).status).toBe(400); // first time needs it
    expect((await saveApp({ clientSecret: 'short' })).status).toBe(400);
    const view = await ok<WizardView>(await saveApp());
    expect(view.google).toMatchObject({
      clientId: fake.clientId,
      hasSecret: true,
      connectedAddress: null,
    });
    expect(JSON.stringify(view)).not.toContain(SECRET);
    const row = (
      await sql<{ client_secret_enc: string }>('SELECT client_secret_enc FROM google_settings')
    )[0]!;
    expect(row.client_secret_enc).not.toContain(SECRET);
    const audit = await sql(
      "SELECT details FROM audit_events WHERE action = 'setup.google_changed'",
    );
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    // Changing only the app ID needs its own secret; the same ID keeps the saved secret.
    expect(
      (await saveApp({ clientId: 'another-app-1234567890', clientSecret: undefined })).status,
    ).toBe(400);
    await ok(await saveApp({ clientSecret: undefined }));
  });

  it('will not switch email on until the chosen provider is set up', async () => {
    const put = (over: Record<string, unknown> = {}) =>
      send('admin', 'PUT', '/mail/settings', {
        enabled: true,
        mailboxAddress: MAILBOX,
        defaultTypeId: null,
        signature: '<p>{{agent}}</p>',
        autoReply: { enabled: false, subject: '', body: '' },
        ...over,
      });
    // Microsoft is chosen and not set up here.
    let res = await put();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Microsoft 365 is not set up');
    await ok(await send('admin', 'PUT', '/setup-wizard/mail-provider', { provider: 'google' }));
    // Google is chosen but the mailbox is not connected yet.
    res = await put();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Google Workspace is not connected');
    expect(
      await ok<WizardCheckResult>(await send('admin', 'POST', '/setup-wizard/google/test')),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('Connect'),
    });
    expect(
      (await send('admin', 'PUT', '/setup-wizard/mail-provider', { provider: 'both' })).status,
    ).toBe(400);
  });

  it('sends the admin to Google as the support mailbox, asking for the one permission and a refresh token', async () => {
    await ok(
      await send('admin', 'PUT', '/mail/settings', {
        enabled: false,
        mailboxAddress: MAILBOX,
        defaultTypeId: null,
        signature: '<p>{{agent}}</p>',
        autoReply: { enabled: false, subject: '', body: '' },
      }),
    );
    const { url } = await ok<{ url: string }>(
      await send('admin', 'POST', '/setup-wizard/google/connect'),
    );
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe(fake.endpoints.authUrl);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: fake.clientId,
      redirect_uri: 'https://desk.example.com/api/google-mail/callback',
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/gmail.modify',
      access_type: 'offline',
      prompt: 'consent',
      code_challenge_method: 'S256',
      login_hint: MAILBOX,
    });
    expect(u.searchParams.get('state')!.length).toBeGreaterThan(20);
    expect(u.searchParams.get('code_challenge')!.length).toBeGreaterThan(20);
  });

  it('refuses a callback with the wrong state, an old attempt, a refusal, or a second use', async () => {
    const start = async () =>
      new URL(
        (await ok<{ url: string }>(await send('admin', 'POST', '/setup-wizard/google/connect')))
          .url,
      ).searchParams.get('state')!;
    const back = async (query: string) =>
      (await send('admin', 'GET', `/google-mail/callback?${query}`)).headers.get('location');
    await start();
    expect(await back(`code=${fake.issueCode()}&state=wrong`)).toBe(
      '/settings/admin?tab=sso&google=expired',
    );
    // The attempt is used up by the wrong try.
    const state = await start();
    expect(await back(`error=access_denied&state=${state}`)).toBe(
      '/settings/admin?tab=sso&google=denied',
    );
    const old = await start();
    await db.pool.query("UPDATE google_settings SET pending_at = now() - interval '11 minutes'");
    expect(await back(`code=${fake.issueCode()}&state=${old}`)).toBe(
      '/settings/admin?tab=sso&google=expired',
    );
    expect(await back(`code=x&state=${old}`)).toBe('/settings/admin?tab=sso&google=expired');
    const view = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
    expect(view.google.connectedAddress).toBeNull();
  });

  it('refuses to connect when a different account signs in than the support mailbox', async () => {
    await db.pool.query("UPDATE mail_settings SET mailbox_address = 'someone.else@example.test'");
    expect(await connect()).toBe('/settings/admin?tab=sso&google=wrong_account');
    const view = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
    expect(view.google.connectedAddress).toBeNull();
    expect(
      (await sql('SELECT refresh_token_enc FROM google_settings'))[0]!.refresh_token_enc,
    ).toBeNull();
    await db.pool.query(`UPDATE mail_settings SET mailbox_address = '${MAILBOX}'`);
  });

  it('connects as the mailbox, keeps the token encrypted and audits it', async () => {
    expect(await connect()).toBe('/settings/admin?tab=sso&google=connected');
    const view = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
    expect(view.google).toMatchObject({ connectedAddress: MAILBOX });
    expect(view.google.connectedAt).not.toBeNull();
    expect(JSON.stringify(view)).not.toContain(fake.refreshToken);
    const row = (
      await sql<{ refresh_token_enc: string; pending_state: string | null }>(
        'SELECT refresh_token_enc, pending_state FROM google_settings',
      )
    )[0]!;
    expect(row.refresh_token_enc).not.toContain(fake.refreshToken);
    expect(row.pending_state).toBeNull();
    expect(
      JSON.stringify(
        await sql("SELECT details FROM audit_events WHERE action = 'setup.google_connected'"),
      ),
    ).not.toContain(fake.refreshToken);
    // A code can only be used once.
    expect(
      await ok<WizardCheckResult>(await send('admin', 'POST', '/setup-wizard/google/test')),
    ).toMatchObject({
      ok: true,
      message: expect.stringContaining(MAILBOX),
    });
  });

  it('once Google is chosen and connected, email can be switched on, and Microsoft is not needed', async () => {
    const view = await ok<MailSettingsView>(
      await send('admin', 'PUT', '/mail/settings', {
        enabled: true,
        mailboxAddress: MAILBOX,
        defaultTypeId: null,
        signature: '<p>Regards,<br>{{agent}}</p>',
        autoReply: { enabled: false, subject: '', body: '' },
      }),
    );
    expect(view).toMatchObject({ enabled: true, provider: 'google', serverConfigured: true });
    expect(await ok(await send('admin', 'POST', '/mail/check'))).toMatchObject({ ok: true });
  });

  let ticket: TicketView;
  const messagesOf = async (reference: string) =>
    ok<MessageView[]>(await send('anika', 'GET', `/tickets/${reference}/messages`));

  it('makes a ticket from a Gmail message and marks it read', async () => {
    await mail.sweepOrganisation(ORG); // moves the start point; nothing yet
    const inbound = fake.deliver({
      from: `"Pat Customer" <${CUSTOMER}>`,
      subject: 'Printer is jammed',
      text: 'Please help',
      html: '<p>Please help</p>',
      messageId: '<first@acme.test>',
    });
    await mail.sweepOrganisation(ORG);
    const rows = await sql<{ id: string }>(
      "SELECT id FROM work_items WHERE kind = 'ticket' ORDER BY created_at DESC LIMIT 1",
    );
    const { rows: ref } = await db.pool.query(
      `SELECT CASE WHEN r.number < 1000000000 THEN r.prefix || '-' || r.number
         ELSE lpad((r.number / 10000)::text, 6, '0') || '-' || lpad((r.number % 10000)::text, 4, '0') END AS ref
       FROM work_item_references r WHERE r.work_item_id = $1 AND r.is_current`,
      [rows[0]!.id],
    );
    ticket = await ok<TicketView>(await send('anika', 'GET', `/tickets/${ref[0].ref as string}`));
    expect(ticket).toMatchObject({
      subject: 'Printer is jammed',
      channel: 'email',
      requester: { email: CUSTOMER, company: { name: 'Acme' } },
    });
    expect(fake.isUnread(inbound.id)).toBe(false);
    // Read once only.
    await mail.sweepOrganisation(ORG);
    expect(await sql("SELECT 1 FROM work_items WHERE kind = 'ticket'")).toHaveLength(1);
  });

  it('sends the agent’s reply through Gmail in the customer’s conversation, and threads the answer to it', async () => {
    await ok(
      await send('admin', 'POST', `/tickets/${ticket.reference}/assign`, {
        teamNodeId: nodes.get('Service Desk'),
        assigneeUserId: users.get('anika'),
      }),
    );
    await ok(
      await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
        kind: 'reply',
        body: 'Open tray 2 please.',
      }),
    );
    expect(await mail.sweepOrganisation(ORG)).toMatchObject({ sent: 1 });
    const out = fake.sent.at(-1)!;
    expect(out.headers).toMatchObject({
      to: CUSTOMER,
      subject: `[${ticket.reference}] Printer is jammed`,
      'in-reply-to': '<first@acme.test>',
    });
    expect(out.threadId).not.toBeNull();
    // The customer answers the email Gmail actually sent (its own Message-ID).
    fake.deliver({
      from: CUSTOMER,
      subject: 'Re: something else',
      text: 'Fixed, thanks!',
      inReplyTo: out.headers['message-id'],
      references: out.headers['message-id'],
    });
    await mail.sweepOrganisation(ORG);
    expect(await sql("SELECT 1 FROM work_items WHERE kind = 'ticket'")).toHaveLength(1);
    expect((await messagesOf(ticket.reference)).at(-1)).toMatchObject({
      body: 'Fixed, thanks!',
      author: { type: 'requester' },
    });
  });

  it('retries a throttled send later', async () => {
    await ok(
      await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
        kind: 'reply',
        body: 'Anything else?',
      }),
    );
    const before = fake.sent.length;
    fake.failNext(429, {}, { 'retry-after': '1' });
    await mail.sweepOrganisation(ORG);
    expect(fake.sent.length).toBe(before);
    await db.pool.query(
      "UPDATE mail_outbox SET next_attempt_at = now() - interval '1 second' WHERE sent_at IS NULL",
    );
    await mail.sweepOrganisation(ORG);
    expect(fake.sent.length).toBe(before + 1);
  });

  it('says plainly when Google stops accepting the sign-in, and the mailbox can be reconnected', async () => {
    fake.revoked = true;
    runtime.invalidate();
    const result = await ok<WizardCheckResult>(
      await send('admin', 'POST', '/setup-wizard/google/test'),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Reconnect');
    fake.revoked = false;
    expect(await connect()).toBe('/settings/admin?tab=sso&google=connected');
    expect(await ok(await send('admin', 'POST', '/mail/check'))).toMatchObject({ ok: true });
  });

  it('disconnects and clears the sign-in, and a different Google app drops the old sign-in', async () => {
    const view = await ok<WizardView>(
      await send('admin', 'POST', '/setup-wizard/google/disconnect'),
    );
    expect(view.google).toMatchObject({ connectedAddress: null, hasSecret: true });
    expect(
      (
        await sql<{ refresh_token_enc: string | null }>(
          'SELECT refresh_token_enc FROM google_settings',
        )
      )[0]!.refresh_token_enc,
    ).toBeNull();
    expect(
      await ok<WizardCheckResult>(await send('admin', 'POST', '/setup-wizard/google/test')),
    ).toMatchObject({ ok: false });
    await connect();
    await ok(
      await saveApp({ clientId: 'another-app-1234567890', clientSecret: 'another-secret-value' }),
    );
    const after = await ok<WizardView>(await send('admin', 'GET', '/setup-wizard'));
    expect(after.google.connectedAddress).toBeNull();
  });

  it('tells the admins when email is on but the chosen provider is not connected', async () => {
    await ok(await send('admin', 'PUT', '/setup-wizard/mail-provider', { provider: 'google' }));
    await db.pool.query(
      'UPDATE mail_settings SET enabled = true, failing_since = NULL, last_error = NULL',
    );
    await mail.sweepOrganisation(ORG);
    const row = (
      await sql<{ last_error: string | null; failing_since: Date | null }>(
        'SELECT last_error, failing_since FROM mail_settings',
      )
    )[0]!;
    expect(row.failing_since).not.toBeNull();
    expect(row.last_error).toContain('Google Workspace is not connected');
  });

  it('switches back to Microsoft 365 and records the choice', async () => {
    const view = await ok<WizardView>(
      await send('admin', 'PUT', '/setup-wizard/mail-provider', { provider: 'microsoft' }),
    );
    expect(view.provider).toBe('microsoft');
    expect(
      await sql("SELECT details FROM audit_events WHERE action = 'setup.mail_provider_changed'"),
    ).toHaveLength(3);
    // Saved mail settings are kept when the provider is switched.
    expect(await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings'))).toMatchObject({
      provider: 'microsoft',
      mailboxAddress: MAILBOX,
    });
  });

  it('keeps each organisation’s Google settings to itself', async () => {
    const other = '00000000-0000-4000-8000-0000000000bb';
    await db.pool.query(
      "INSERT INTO organisations (id, name, slug, time_zone) VALUES ($1, 'Other', 'other', 'UTC')",
      [other],
    );
    await withOrganisation(db.appPool, other, async (client) => {
      const { rows } = await client.query('SELECT count(*)::int AS n FROM google_settings');
      expect(rows[0].n).toBe(0);
    });
  });
});
