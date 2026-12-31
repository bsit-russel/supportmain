import 'reflect-metadata';
import { AuthService } from './auth.service';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { hashPassword, verifyPassword } from './passwords';
import { SESSION_COOKIE } from './sessions';

describe('passwords', () => {
  it('hashes with Argon2id and checks the password', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(stored, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(stored, 'wrong')).toBe(false);
  });

  it('never accepts a missing or broken hash', async () => {
    expect(await verifyPassword(null, 'anything')).toBe(false);
    expect(await verifyPassword('', '')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'anything')).toBe(false);
  });
});

describe.skipIf(!testDatabaseUrl)('email and password sign-in', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let org: string;
  const password = 'Sup3r-secret-pass';

  async function addUser(email: string, status: string, pass: string | null): Promise<string> {
    const { rows } = await db.pool.query(
      'INSERT INTO users (organisation_id, email, display_name, password_hash, status) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [org, email, email.split('@')[0], pass ? await hashPassword(pass) : null, status],
    );
    return rows[0].id as string;
  }

  async function login(email: string, pass: string): Promise<Response> {
    return fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: pass }),
    });
  }

  function sessionCookie(res: Response): string {
    const header = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(header, 'a session cookie is set').toBeTruthy();
    return header!.split(';')[0]!;
  }

  async function me(cookie: string): Promise<Response> {
    return fetch(`${base}/auth/me`, { headers: { cookie } });
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    org = (
      await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id")
    ).rows[0].id as string;
    await addUser('agent@example.com', 'active', password);
    await addUser('gone@example.com', 'disabled', password);
    await addUser('sso@example.com', 'active', null);
    await addUser('lock@example.com', 'active', password);

    const config = loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      SESSION_IDLE_MINUTES: '30',
      SESSION_MAX_HOURS: '8',
      SIGN_IN_MAX_ATTEMPTS: '3',
      SIGN_IN_LOCKOUT_MINUTES: '15',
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

  it('signs in with the right password and sets a secure session cookie', async () => {
    const res = await login('Agent@Example.com', password);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { email: string } }).user.email).toBe(
      'agent@example.com',
    );
    const header = res.headers.getSetCookie().join('\n');
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/Secure/i);
    expect(header).toMatch(/SameSite=Lax/i);
    const who = await me(sessionCookie(res));
    expect(who.status).toBe(200);
    expect(((await who.json()) as { user: { email: string } }).user.email).toBe(
      'agent@example.com',
    );
  });

  it('gives the same answer for a wrong password, an unknown email, a disabled account and an SSO-only account', async () => {
    const answers = await Promise.all([
      login('agent@example.com', 'wrong'),
      login('nobody@example.com', password),
      login('gone@example.com', 'wrong'),
      login('sso@example.com', ''),
      login('sso@example.com', 'anything'),
    ]);
    const statuses = answers.map((r) => r.status);
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses[3]).toBe(400);
    expect(statuses[4]).toBe(401);
    const messages = await Promise.all(
      answers.slice(0, 3).map(async (r) => ((await r.json()) as { message: string }).message),
    );
    expect(new Set(messages).size).toBe(1);
    for (const r of answers) expect(r.headers.getSetCookie()).toEqual([]);
  });

  it('says an account is disabled, but only once the password is right', async () => {
    const res = await login('gone@example.com', password);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { message: string }).message).toBe(
      'This account is disabled. Please contact your administrator.',
    );
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('stores only a hash of the session token', async () => {
    const cookie = sessionCookie(await login('agent@example.com', password));
    const token = cookie.split('=')[1]!.split('.')[1]!;
    const { rows } = await db.pool.query('SELECT token_hash FROM sessions');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.token_hash).not.toContain(token);
  });

  it('rejects missing, made-up and tampered cookies', async () => {
    expect((await fetch(`${base}/auth/me`)).status).toBe(401);
    expect((await me(`${SESSION_COOKIE}=nonsense`)).status).toBe(401);
    const cookie = sessionCookie(await login('agent@example.com', password));
    const [orgPart, token] = cookie.split('=')[1]!.split('.');
    const otherOrg = '11111111-1111-4111-8111-111111111111';
    expect((await me(`${SESSION_COOKIE}=${otherOrg}.${token}`)).status).toBe(401);
    const flipped = token!.slice(0, -1) + (token!.endsWith('A') ? 'B' : 'A');
    expect((await me(`${SESSION_COOKIE}=${orgPart}.${flipped}`)).status).toBe(401);
  });

  it('signs out: the cookie stops working', async () => {
    const cookie = sessionCookie(await login('agent@example.com', password));
    const out = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(204);
    expect(out.headers.getSetCookie().join('\n')).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
    expect((await me(cookie)).status).toBe(401);
    const { rows } = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'sign_out' ORDER BY occurred_at DESC LIMIT 1",
    );
    expect(rows[0].details).toEqual({ reason: 'manual' });
  });

  it('ends idle sessions, expired sessions, and sessions of disabled users', async () => {
    const idle = sessionCookie(await login('agent@example.com', password));
    const expired = sessionCookie(await login('agent@example.com', password));
    const hash = async (cookie: string) => {
      const { createHash } = await import('node:crypto');
      return createHash('sha256').update(cookie.split('.')[1]!).digest('hex');
    };
    await db.pool.query(
      "UPDATE sessions SET last_seen_at = now() - interval '31 minutes' WHERE token_hash = $1",
      [await hash(idle)],
    );
    await db.pool.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [await hash(expired)],
    );
    expect((await me(idle)).status).toBe(401);
    expect((await me(expired)).status).toBe(401);

    const live = sessionCookie(await login('agent@example.com', password));
    expect((await me(live)).status).toBe(200);
    await db.pool.query("UPDATE users SET status = 'disabled' WHERE email = 'agent@example.com'");
    expect((await me(live)).status).toBe(401);
    await db.pool.query("UPDATE users SET status = 'active' WHERE email = 'agent@example.com'");
  });

  describe('inactivity', () => {
    const hash = async (cookie: string) => {
      const { createHash } = await import('node:crypto');
      return createHash('sha256').update(cookie.split('.')[1]!).digest('hex');
    };
    /** A fully signed-in session (MFA done) that was last used this many minutes ago. */
    async function idleSession(minutes: number): Promise<{ cookie: string; id: string }> {
      const cookie = sessionCookie(await login('agent@example.com', password));
      const { rows } = await db.pool.query(
        `UPDATE sessions SET mfa_verified_at = now(),
                last_seen_at = now() - make_interval(mins => $2)
         WHERE token_hash = $1 RETURNING id`,
        [await hash(cookie), minutes],
      );
      return { cookie, id: rows[0].id as string };
    }
    const idle = (cookie: string) => fetch(`${base}/auth/idle`, { headers: { cookie } });

    afterEach(async () => {
      await db.pool.query('DELETE FROM idle_timeouts');
      await db.pool.query('DELETE FROM role_grants');
    });

    it('says how long is left without counting the check as activity', async () => {
      const { cookie } = await idleSession(20);
      for (let i = 0; i < 2; i++) {
        const res = await idle(cookie);
        expect(res.status).toBe(200);
        const { secondsLeft } = (await res.json()) as { secondsLeft: number };
        expect(secondsLeft).toBeGreaterThan(590);
        expect(secondsLeft).toBeLessThanOrEqual(600);
      }
    });

    it('counts activity, which keeps the session going', async () => {
      const { cookie } = await idleSession(20);
      const res = await fetch(`${base}/auth/activity`, { method: 'POST', headers: { cookie } });
      expect(res.status).toBe(204);
      const { secondsLeft } = (await (await idle(cookie)).json()) as { secondsLeft: number };
      expect(secondsLeft).toBeGreaterThan(1790);
    });

    it('signs out after the role’s time, records why and when, and says so once', async () => {
      // The agent has no role, so counts as a team member.
      await db.pool.query(
        "INSERT INTO idle_timeouts (organisation_id, role, minutes) VALUES ($1, 'member', 15)",
        [org],
      );
      const { cookie, id } = await idleSession(20);
      const check = await idle(cookie);
      expect(check.status).toBe(401);
      expect(((await check.json()) as { code: string }).code).toBe('signed_out_idle');

      const { rows } = await db.pool.query(
        `SELECT details, now() - occurred_at AS ago FROM audit_events
         WHERE action = 'sign_out' AND target_id = $1`,
        [id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].details).toEqual({ reason: 'timeout', minutes: 15 });
      // Recorded at the moment it timed out (5 minutes ago), not when it was noticed.
      expect(rows[0].ago.minutes).toBe(5);

      const who = await me(cookie);
      expect(who.status).toBe(401);
      const body = (await who.json()) as { code: string; message: string };
      expect(body.code).toBe('signed_out_idle');
      expect(body.message).toBe(
        'You were signed out after 15 minutes without activity. Please sign in again.',
      );
      expect(who.headers.getSetCookie().join('\n')).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
      // Still only one entry, however often the dead cookie is used.
      await me(cookie);
      const again = await db.pool.query(
        "SELECT 1 FROM audit_events WHERE action = 'sign_out' AND target_id = $1",
        [id],
      );
      expect(again.rowCount).toBe(1);
    });

    it('records sessions that ran out unnoticed when someone next signs in', async () => {
      const { id } = await idleSession(45);
      await login('agent@example.com', password);
      const { rows } = await db.pool.query('SELECT end_reason FROM sessions WHERE id = $1', [id]);
      expect(rows[0].end_reason).toBe('timeout');
      const audit = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'sign_out' AND target_id = $1",
        [id],
      );
      expect(audit.rows[0].details).toEqual({ reason: 'timeout', minutes: 30 });
    });

    it('gives someone with several roles the shortest time', async () => {
      const { rows } = await db.pool.query(
        "SELECT id FROM users WHERE email = 'agent@example.com'",
      );
      await db.pool.query(
        "INSERT INTO role_grants (organisation_id, user_id, role) VALUES ($1, $2, 'global_admin')",
        [org, rows[0].id],
      );
      await db.pool.query(
        `INSERT INTO idle_timeouts (organisation_id, role, minutes)
         VALUES ($1, 'global_admin', 10), ($1, 'member', 60)`,
        [org],
      );
      const cookie = sessionCookie(await login('agent@example.com', password));
      const body = (await (await me(cookie)).json()) as { idleMinutes: number };
      expect(body.idleMinutes).toBe(10);
    });
  });

  it('locks the account after too many wrong passwords and says so', async () => {
    const wrong = [];
    for (let i = 0; i < 3; i++) wrong.push(await login('lock@example.com', 'wrong'));
    // The attempt that reaches the limit already reports the lock.
    expect(wrong.map((r) => r.status)).toEqual([401, 401, 423]);
    // Now locked: even the right password is refused, with a message saying why.
    const locked = await login('lock@example.com', password);
    expect(locked.status).toBe(423);
    const body = (await locked.json()) as { message: string; code: string };
    expect(body.code).toBe('account_locked');
    expect(body.message).toBe(
      'This account is locked after too many wrong passwords. Try again in 15 minutes, or ask an administrator to unlock it.',
    );
    expect(locked.headers.getSetCookie()).toEqual([]);
    const { rows } = await db.pool.query(
      `SELECT f.locked_until > now() + interval '14 minutes' AS locked FROM sign_in_failures f
       JOIN users u ON u.id = f.user_id WHERE u.email = 'lock@example.com'`,
    );
    expect(rows).toEqual([{ locked: true }]);
    // Once the lockout has passed, the right password works again and the count is cleared.
    await db.pool.query("UPDATE sign_in_failures SET locked_until = now() - interval '1 second'");
    expect((await login('lock@example.com', password)).status).toBe(200);
    const after = await db.pool.query(
      "SELECT failed_sign_ins, locked_until FROM users WHERE email = 'lock@example.com'",
    );
    expect(after.rows[0]).toEqual({ failed_sign_ins: 0, locked_until: null });
  });

  it('clears the count of wrong passwords after a successful sign-in', async () => {
    await login('lock@example.com', 'wrong');
    await login('lock@example.com', 'wrong');
    expect((await login('lock@example.com', password)).status).toBe(200);
    await login('lock@example.com', 'wrong');
    await login('lock@example.com', 'wrong');
    expect((await login('lock@example.com', password)).status).toBe(200);
  });

  it('counts wrong passwords sent at the same moment', async () => {
    await db.pool.query(
      "UPDATE users SET failed_sign_ins = 0, locked_until = NULL WHERE email = 'lock@example.com'",
    );
    await Promise.all([1, 2, 3, 4].map(() => login('lock@example.com', 'wrong')));
    expect((await login('lock@example.com', password)).status).toBe(423);
    await db.pool.query('DELETE FROM sign_in_failures');
    await db.pool.query(
      "UPDATE users SET failed_sign_ins = 0, locked_until = NULL WHERE email = 'lock@example.com'",
    );
  });

  it('locks out only the address that guessed, until many addresses have', async () => {
    const auth = app.get(AuthService);
    const from = (ipAddress: string, pass: string) =>
      auth.signIn('lock@example.com', pass, { ipAddress }).then((r) => r.status);
    for (let i = 0; i < 3; i++) await from('203.0.113.1', 'wrong');
    expect(await from('203.0.113.1', password)).toBe('locked');
    expect(await from('203.0.113.2', password)).toBe('ok');
    // Three at a time from six addresses reaches the account's own limit (6 × 3).
    for (let a = 10; a < 16; a++) {
      for (let i = 0; i < 3; i++) await from(`203.0.113.${a}`, 'wrong');
    }
    expect(await from('203.0.113.99', password)).toBe('locked');
    await db.pool.query('DELETE FROM sign_in_failures');
    await db.pool.query(
      "UPDATE users SET failed_sign_ins = 0, locked_until = NULL WHERE email = 'lock@example.com'",
    );
  });

  it('keeps each organisation’s sessions behind row-level security', async () => {
    await login('agent@example.com', password);
    const { rows } = await db.appPool.query('SELECT count(*)::int AS n FROM sessions');
    expect(rows[0].n).toBe(0);
  });
});
