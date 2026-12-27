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
import { SetupService, slugFor } from './setup.service';

describe('setup helpers', () => {
  it('makes a simple address-style name from the organisation name', () => {
    expect(slugFor('Byte Size IT (Pty) Ltd')).toBe('byte-size-it-pty-ltd');
    expect(slugFor('Café Ünïcode')).toBe('cafe-unicode');
    expect(slugFor('!!!')).toBe('organisation');
  });
});

describe.skipIf(!testDatabaseUrl)('first-run setup', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let setup: SetupService;

  const details = {
    organisationName: 'Byte Size IT',
    timeZone: 'Africa/Johannesburg',
    displayName: 'First Admin',
    email: 'First@Example.com',
    password: 'a-long-enough-password',
  };

  const post = (body: unknown) =>
    fetch(`${base}/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    db = await createTestDatabase();
    const config = loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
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
    setup = app.get(SetupService);
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('says setup is needed on a new install, and has printed a code', async () => {
    expect(await (await fetch(`${base}/setup`)).json()).toEqual({ needed: true });
    expect(setup.currentCode()).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });

  it('refuses a wrong code, a weak password and a made-up time zone', async () => {
    expect((await post({ ...details, code: 'WRONG-CODE' })).status).toBe(403);
    const code = setup.currentCode()!;
    expect((await post({ ...details, code, password: 'short' })).status).toBe(400);
    expect((await post({ ...details, code, timeZone: 'Mars/Olympus' })).status).toBe(400);
    expect(
      ((await fetch(`${base}/setup`).then((r) => r.json())) as { needed: boolean }).needed,
    ).toBe(true);
  });

  it('replaces the code after too many wrong guesses', async () => {
    const before = setup.currentCode();
    for (let i = 0; i < 10; i += 1) await post({ ...details, code: `GUESS-${i}` });
    expect(setup.currentCode()).not.toBe(before);
    expect((await post({ ...details, code: before })).status).toBe(403);
  });

  it('creates the organisation and a super admin, once, then asks for MFA setup', async () => {
    const code = setup.currentCode()!.toLowerCase().replace('-', ' ');
    // Two at once: only one can win.
    const [a, b] = await Promise.all([post({ ...details, code }), post({ ...details, code })]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const winner = a.status === 201 ? a : b;
    expect(((await winner.json()) as { mfa: string }).mfa).toBe('setup');
    const cookie = winner.headers.getSetCookie()[0]!.split(';')[0]!;

    const me = (await (await fetch(`${base}/auth/me`, { headers: { cookie } })).json()) as {
      user: { email: string };
      mfa: string;
    };
    expect(me).toMatchObject({ user: { email: 'first@example.com' }, mfa: 'setup' });
    // Nothing else works until the authenticator is set up.
    expect((await fetch(`${base}/access/me`, { headers: { cookie } })).status).toBe(403);

    const { rows } = await db.pool.query(
      `SELECT o.name, o.slug, o.time_zone, u.status,
              EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = u.id
                      AND g.role = 'global_admin') AS admin
       FROM organisations o JOIN users u ON u.organisation_id = o.id`,
    );
    expect(rows).toEqual([
      {
        name: 'Byte Size IT',
        slug: 'byte-size-it',
        time_zone: 'Africa/Johannesburg',
        status: 'active',
        admin: true,
      },
    ]);
    expect(setup.currentCode()).toBeNull();
  });

  it('is closed for good once set up', async () => {
    expect(await (await fetch(`${base}/setup`)).json()).toEqual({ needed: false });
    expect((await post({ ...details, code: 'ANYTHING' })).status).toBe(409);
  });
});
