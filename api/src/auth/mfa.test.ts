import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as OTPAuth from 'otpauth';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { withOrganisation } from '../db/tenant';
import { AuthService } from './auth.service';
import { checkTotp, decryptSecret, encryptSecret, hashRecoveryCode, newTotpSecret } from './mfa';
import { resetMfa } from './mfa.service';
import { hashPassword } from './passwords';
import { SESSION_COOKIE } from './sessions';

const KEY = Buffer.from('0123456789abcdef0123456789abcdef');

/** The code an authenticator app would show for a secret, at a given time. */
function codeFor(secret: string, at = Date.now()): string {
  return new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({
    timestamp: at,
  });
}

describe('MFA building blocks', () => {
  it('encrypts secrets so the database never holds them in the clear', () => {
    const stored = encryptSecret('JBSWY3DPEHPK3PXP', KEY);
    expect(stored).not.toContain('JBSWY3DPEHPK3PXP');
    expect(encryptSecret('JBSWY3DPEHPK3PXP', KEY)).not.toBe(stored);
    expect(decryptSecret(stored, KEY)).toBe('JBSWY3DPEHPK3PXP');
    expect(() => decryptSecret(stored, Buffer.alloc(32, 1))).toThrow();
  });

  it('accepts the current code and its neighbours, and refuses reuse', () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 30_000);
    expect(checkTotp(secret, 'a@example.com', codeFor(secret, now), null, now)).toBe(step);
    expect(checkTotp(secret, 'a@example.com', codeFor(secret, now - 30_000), null, now)).toBe(
      step - 1,
    );
    expect(checkTotp(secret, 'a@example.com', codeFor(secret, now - 90_000), null, now)).toBeNull();
    expect(checkTotp(secret, 'a@example.com', codeFor(secret, now), step, now)).toBeNull();
    expect(checkTotp(secret, 'a@example.com', 'abcdef', null, now)).toBeNull();
  });

  it('names the organisation in the authenticator entry', () => {
    const { uri } = newTotpSecret('a@example.com', 'Byte Size IT');
    expect(decodeURIComponent(uri)).toContain('issuer=SupportMain (Byte Size IT)');
    expect(decodeURIComponent(newTotpSecret('a@example.com').uri)).toContain('issuer=SupportMain&');
  });

  it('treats recovery codes the same with or without the dash and in any case', () => {
    expect(hashRecoveryCode('k7m2q-9xwpa')).toBe(hashRecoveryCode('K7M2Q9XWPA'));
  });
});

describe.skipIf(!testDatabaseUrl)('required MFA', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let org: string;
  let userId: string;
  const password = 'a-good-password';

  async function call(path: string, cookie: string, body?: unknown): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function signIn(): Promise<{ cookie: string; mfa: string }> {
    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'pat@example.com', password }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mfa: string };
    return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, mfa: body.mfa };
  }

  async function mfaState(cookie: string): Promise<string> {
    return ((await (await call('/auth/me', cookie)).json()) as { mfa: string }).mfa;
  }

  /** Signs in and sets up the authenticator; returns the secret, recovery codes and cookie. */
  let secret: string;
  let recoveryCodes: string[];

  beforeAll(async () => {
    db = await createTestDatabase();
    org = (
      await db.pool.query("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id")
    ).rows[0].id as string;
    userId = (
      await db.pool.query(
        "INSERT INTO users (organisation_id, email, display_name, password_hash, status) VALUES ($1, 'pat@example.com', 'Pat', $2, 'active') RETURNING id",
        [org, await hashPassword(password)],
      )
    ).rows[0].id as string;
    const config = loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: KEY.toString('base64'),
      SIGN_IN_MAX_ATTEMPTS: '3',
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

  it('never lets a password alone complete sign-in: setup comes first', async () => {
    const { cookie, mfa } = await signIn();
    expect(mfa).toBe('setup');
    expect(await mfaState(cookie)).toBe('setup');
    // Protected endpoints refuse a session that hasn't done MFA.
    const blocked = await call('/auth/mfa/recovery-codes', cookie, {});
    expect(blocked.status).toBe(403);
    // Verifying makes no sense before setup.
    expect((await call('/auth/mfa/verify', cookie, { code: '123456' })).status).toBe(409);
  });

  it('sets up an authenticator app with a QR code, stores the secret encrypted, and hands out recovery codes', async () => {
    const { cookie } = await signIn();
    const start = await call('/auth/mfa/setup', cookie, {});
    expect(start.status).toBe(200);
    const body = (await start.json()) as { uri: string; secret: string };
    expect(body.uri).toMatch(/^otpauth:\/\/totp\/SupportMain%20\(A\):pat%40example\.com\?/);
    secret = body.secret;
    const { rows } = await db.pool.query('SELECT totp_secret FROM users WHERE id = $1', [userId]);
    expect(rows[0].totp_secret).not.toContain(secret);

    expect((await call('/auth/mfa/setup/confirm', cookie, { code: '000000' })).status).toBe(400);
    const confirm = await call('/auth/mfa/setup/confirm', cookie, { code: codeFor(secret) });
    expect(confirm.status).toBe(200);
    recoveryCodes = ((await confirm.json()) as { recoveryCodes: string[] }).recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
    expect(recoveryCodes[0]).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(await mfaState(cookie)).toBe('verified');
    // Fully signed in now, so new recovery codes can be made; they replace the first set.
    const fresh = await call('/auth/mfa/recovery-codes', cookie, {});
    expect(fresh.status).toBe(200);
    const replaced = recoveryCodes;
    recoveryCodes = ((await fresh.json()) as { recoveryCodes: string[] }).recoveryCodes;
    expect(recoveryCodes).not.toEqual(replaced);
  });

  it('refuses to set up a second authenticator over the first', async () => {
    const { cookie } = await signIn();
    expect((await call('/auth/mfa/setup', cookie, {})).status).toBe(409);
  });

  it('asks for a code at the next sign-in, and refuses a code used twice', async () => {
    const { cookie, mfa } = await signIn();
    expect(mfa).toBe('code');
    // The code used to confirm setup was already used.
    const wait = 30_000 - (Date.now() % 30_000);
    const code = codeFor(secret, Date.now() + wait + 10);
    // A code from the next 30-second window is accepted (clock drift allowance).
    expect((await call('/auth/mfa/verify', cookie, { code })).status).toBe(200);
    expect(await mfaState(cookie)).toBe('verified');
    const second = await signIn();
    expect((await call('/auth/mfa/verify', second.cookie, { code })).status).toBe(400);
  });

  it('accepts each recovery code once', async () => {
    const first = await signIn();
    const ok = await call('/auth/mfa/verify', first.cookie, {
      code: recoveryCodes[0]!.toLowerCase(),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ usedRecoveryCode: true, recoveryCodesLeft: 9 });
    const again = await signIn();
    expect((await call('/auth/mfa/verify', again.cookie, { code: recoveryCodes[0] })).status).toBe(
      400,
    );
  });

  it('locks the account after too many wrong codes, however often the password is typed', async () => {
    await db.pool.query('UPDATE users SET failed_sign_ins = 0 WHERE id = $1', [userId]);
    await db.pool.query('DELETE FROM sign_in_failures');
    const statuses = [];
    let cookie = '';
    for (let i = 0; i < 3; i++) {
      // A fresh password sign-in before each guess must not start the count again.
      cookie = (await signIn()).cookie;
      statuses.push((await call('/auth/mfa/verify', cookie, { code: '000000' })).status);
    }
    expect(statuses).toEqual([400, 400, 423]);
    const locked = await call('/auth/mfa/verify', cookie, { code: recoveryCodes[1] });
    expect(locked.status).toBe(423);
    expect(((await locked.json()) as { message: string }).message).toMatch(/wrong codes/);
    await db.pool.query('UPDATE users SET locked_until = NULL, failed_sign_ins = 0 WHERE id = $1', [
      userId,
    ]);
    await db.pool.query('DELETE FROM sign_in_failures');
  });

  it('never asks a Microsoft sign-in for a SupportMain code, since Microsoft does the MFA', async () => {
    const auth = app.get(AuthService);
    const result = (await auth.signInWithMicrosoft('pat@example.com', {})) as { cookie: string };
    expect(await mfaState(`${SESSION_COOKIE}=${result.cookie}`)).toBe('verified');
  });

  it('an admin reset turns MFA off, signs the person out, and setup starts again', async () => {
    const { cookie } = await signIn();
    await withOrganisation(db.appPool, org, (client) => resetMfa(client, userId));
    expect((await call('/auth/me', cookie)).status).toBe(401);
    const { rows } = await db.pool.query(
      'SELECT count(*)::int AS n FROM recovery_codes WHERE user_id = $1',
      [userId],
    );
    expect(rows[0].n).toBe(0);
    expect((await signIn()).mfa).toBe('setup');
  });
});
