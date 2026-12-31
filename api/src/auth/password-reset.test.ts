import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { withOrganisation } from '../db/tenant';
import type { EmailMessage, Mailer } from '../mail/mailer';
import { AuthService } from './auth.service';
import { MicrosoftSignIn } from './microsoft';
import { sendPasswordResetEmail } from './password-reset';
import { hashPassword } from './passwords';
import { SESSION_COOKIE } from './sessions';

class FakeMailer implements Mailer {
  sent: EmailMessage[] = [];
  fail = false;
  async send(message: EmailMessage): Promise<void> {
    if (this.fail) throw new Error('mail server down');
    this.sent.push(message);
  }
}

describe.skipIf(!testDatabaseUrl)('password reset and Microsoft sign-in', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let org: string;
  let userId: string;
  const mailer = new FakeMailer();
  const deps = { mailer, deskHost: 'desk.example.com' };

  async function post(path: string, body: unknown, cookie?: string): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  }

  async function login(password: string): Promise<Response> {
    return post('/auth/login', { email: 'pat@example.com', password });
  }

  /** Runs the background job directly, as the worker would. */
  async function runResetJob(): Promise<string | undefined> {
    const before = mailer.sent.length;
    await withOrganisation(db.appPool, org, (client) =>
      sendPasswordResetEmail(client, userId, deps),
    );
    const message = mailer.sent[before];
    return message?.text.match(/#token=([^\s]+)/)?.[1];
  }

  async function queuedResetJobs(): Promise<number> {
    const { rows } = await db.pool.query(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'password-reset-email'",
    );
    return rows[0].n as number;
  }

  async function clearCooldown(): Promise<void> {
    await db.pool.query("UPDATE password_reset_tokens SET created_at = now() - interval '1 hour'");
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    org = (
      await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id")
    ).rows[0].id as string;
    userId = (
      await db.pool.query(
        "INSERT INTO users (organisation_id, email, display_name, password_hash, status) VALUES ($1, 'pat@example.com', 'Pat', $2, 'active') RETURNING id",
        [org, await hashPassword('old-password-123')],
      )
    ).rows[0].id as string;

    const config = loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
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

  it('answers the same for known and unknown addresses, and only queues an email for a real account', async () => {
    const known = await post('/auth/password-reset', { email: 'Pat@Example.com' });
    const unknown = await post('/auth/password-reset', { email: 'nobody@example.com' });
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(await known.json()).toEqual(await unknown.json());
    expect(await queuedResetJobs()).toBe(1);
    // Asking again straight away doesn't queue another email.
    await post('/auth/password-reset', { email: 'pat@example.com' });
    expect(await queuedResetJobs()).toBe(1);
  });

  it('emails a one-time link and stores only its hash', async () => {
    const token = await runResetJob();
    expect(token).toMatch(new RegExp(`^${org}\\.[A-Za-z0-9_-]{43}$`));
    const message = mailer.sent.at(-1)!;
    expect(message.to).toBe('pat@example.com');
    expect(message.subject).toBe('Reset your SupportMain password');
    expect(message.text).toContain('https://desk.example.com/reset-password#token=');
    const { rows } = await db.pool.query('SELECT token_hash FROM password_reset_tokens');
    for (const row of rows) expect(row.token_hash).not.toContain(token!.split('.')[1]);
  });

  it('sends at most one email per person every two minutes', async () => {
    const before = mailer.sent.length;
    expect(await runResetJob()).toBeUndefined();
    expect(mailer.sent.length).toBe(before);
  });

  it('keeps no link when the email cannot be sent, so the job can be retried', async () => {
    await clearCooldown();
    const { rows: before } = await db.pool.query(
      'SELECT count(*)::int AS n FROM password_reset_tokens',
    );
    mailer.fail = true;
    await expect(runResetJob()).rejects.toThrow('mail server down');
    mailer.fail = false;
    const { rows: after } = await db.pool.query(
      'SELECT count(*)::int AS n FROM password_reset_tokens',
    );
    expect(after[0].n).toBe(before[0].n);
  });

  it('sets a new password, signs out other sessions, and uses up the link', async () => {
    await clearCooldown();
    const oldSession = (await login('old-password-123')).headers.getSetCookie()[0]!.split(';')[0]!;
    const token = (await runResetJob())!;

    const weak = await post('/auth/password-reset/complete', { token, password: 'short' });
    expect(weak.status).toBe(400);
    expect(((await weak.json()) as { message: string }).message).toBe(
      'Use at least 12 characters.',
    );

    const check = async () =>
      ((await (await post('/auth/password-reset/check', { token })).json()) as { usable: boolean })
        .usable;
    expect(await check()).toBe(true);

    const done = await post('/auth/password-reset/complete', {
      token,
      password: 'brand-new-password',
    });
    expect(done.status).toBe(204);
    expect((await login('old-password-123')).status).toBe(401);
    expect((await login('brand-new-password')).status).toBe(200);
    const me = await fetch(`${base}/auth/me`, { headers: { cookie: oldSession } });
    expect(me.status).toBe(401);

    expect(await check()).toBe(false);
    const again = await post('/auth/password-reset/complete', {
      token,
      password: 'another-password-1',
    });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { message: string }).message).toMatch(/expired or has already/);
  });

  it('refuses expired, replaced and made-up links', async () => {
    await clearCooldown();
    const first = (await runResetJob())!;
    await clearCooldown();
    const second = (await runResetJob())!;
    // The newer link replaces the older one.
    expect(
      (await post('/auth/password-reset/complete', { token: first, password: 'x'.repeat(14) }))
        .status,
    ).toBe(400);
    await db.pool.query(
      "UPDATE password_reset_tokens SET expires_at = now() - interval '1 second' WHERE used_at IS NULL",
    );
    expect(
      (await post('/auth/password-reset/complete', { token: second, password: 'x'.repeat(14) }))
        .status,
    ).toBe(400);
    expect(
      (await post('/auth/password-reset/complete', { token: 'nonsense', password: 'x'.repeat(14) }))
        .status,
    ).toBe(400);
    for (const token of [first, second, 'nonsense']) {
      const res = await post('/auth/password-reset/check', { token });
      expect(await res.json()).toEqual({ usable: false });
    }
  });

  it('clears a lockout when the password is reset', async () => {
    await clearCooldown();
    await db.pool.query(
      "UPDATE users SET locked_until = now() + interval '10 minutes' WHERE id = $1",
      [userId],
    );
    const token = (await runResetJob())!;
    await post('/auth/password-reset/complete', { token, password: 'unlocked-password' });
    expect((await login('unlocked-password')).status).toBe(200);
  });

  it('sends no self-service link to an account without a password, only how to sign in', async () => {
    await clearCooldown();
    const { rows } = await db.pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    await db.pool.query('UPDATE users SET password_hash = NULL WHERE id = $1', [userId]);
    expect(await runResetJob()).toBeUndefined();
    expect(mailer.sent.at(-1)!.text).toContain('Sign in with Microsoft');
    // An admin can still send one, to move the person to a password.
    const before = mailer.sent.length;
    await withOrganisation(db.appPool, org, (client) =>
      sendPasswordResetEmail(client, userId, deps, true),
    );
    expect(mailer.sent[before]!.text).toContain('#token=');
    await db.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      userId,
      rows[0].password_hash,
    ]);
  });

  it('hides Microsoft sign-in while Microsoft 365 is not set up', async () => {
    const options = await fetch(`${base}/auth/options`);
    expect(await options.json()).toEqual({ microsoft: false });
    const start = await fetch(`${base}/auth/microsoft`, { redirect: 'manual' });
    expect(start.status).toBe(302);
    expect(start.headers.get('location')).toBe('/?signin_error=microsoft_unavailable');
  });

  it('signs in a person Microsoft vouched for only when they have an active account', async () => {
    const auth = app.get(AuthService);
    expect(await auth.signInWithMicrosoft('stranger@example.com', {})).toBeNull();
    const result = (await auth.signInWithMicrosoft('PAT@example.com', {})) as { cookie: string };
    expect(result).not.toBeNull();
    const me = await fetch(`${base}/auth/me`, {
      headers: { cookie: `${SESSION_COOKIE}=${result.cookie}` },
    });
    expect(me.status).toBe(200);
    const { rows } = await db.pool.query(
      "SELECT count(*)::int AS n FROM sessions WHERE auth_method = 'microsoft'",
    );
    expect(rows[0].n).toBe(1);
  });

  it('refuses a Microsoft callback without the matching sign-in cookie', async () => {
    const ms = new MicrosoftSignIn(
      {
        tenantId: '11111111-2222-3333-4444-555555555555',
        clientId: '66666666-7777-8888-9999-000000000000',
        clientSecret: 'x',
        mailFrom: 'support@example.com',
      },
      'desk.example.com',
    );
    expect(ms.redirectUri).toBe('https://desk.example.com/api/auth/microsoft/callback');
    await expect(ms.finish('/auth/microsoft/callback?code=x&state=y', undefined)).rejects.toThrow(
      /expired or was started in another browser/,
    );
  });
});
