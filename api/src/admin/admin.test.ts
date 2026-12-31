import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AccessSummary, PersonView, TreeNodeView } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import {
  completePasswordReset,
  isResetLinkUsable,
  sendInviteEmail,
  sendPasswordResetEmail,
} from '../auth/password-reset';
import { hashPassword } from '../auth/passwords';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import type { EmailMessage, Mailer } from '../mail/mailer';

class FakeMailer implements Mailer {
  sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

describe.skipIf(!testDatabaseUrl)('admin screens API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const nodes = new Map<string, string>();
  const users = new Map<string, string>();
  const mailer = new FakeMailer();
  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  /** A signed-in, MFA-complete session cookie for a demo person (by first name). */
  async function as(name: string): Promise<string> {
    const value = await withOrganisation(db.appPool, ORG, (client) =>
      createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
    );
    return `${SESSION_COOKIE}=${value}`;
  }

  async function call(
    method: string,
    path: string,
    cookie: string,
    body?: unknown,
  ): Promise<Response> {
    return fetch(`${base}/admin${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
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

  describe('people', () => {
    it('lists everyone for the super admin and for leads, but not for agents', async () => {
      const res = await call('GET', '/people', await as('admin'));
      expect(res.status).toBe(200);
      const people = (await res.json()) as PersonView[];
      expect(people).toHaveLength(8);
      expect(people.find((p) => p.email === 'admin@example.com')!.canLock).toBe(false);
      const lerato = people.find((p) => p.email === 'lerato@example.com')!;
      expect(lerato.roles).toEqual([{ role: 'lead', nodeId: nodes.get('Support') }]);
      expect(lerato.memberOf).toEqual([]);
      expect(lerato.cLevel).toBe(false);
      expect(people.find((p) => p.email === 'admin@example.com')!.globalAdmin).toBe(true);
      expect((await call('GET', '/people', await as('lerato'))).status).toBe(200);
      expect((await call('GET', '/people', await as('anika'))).status).toBe(403);
      expect((await call('GET', '/people', await as('sipho'))).status).toBe(403);
    });

    it('lets only a super admin invite, and queues the invitation email', async () => {
      const person = { email: 'New.Person@Example.com', displayName: 'New Person' };
      expect((await call('POST', '/people', await as('lerato'), person)).status).toBe(403);
      const res = await call('POST', '/people', await as('admin'), person);
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      const { rows } = await db.pool.query('SELECT email, status FROM users WHERE id = $1', [id]);
      expect(rows[0]).toEqual({ email: 'new.person@example.com', status: 'invited' });
      const jobs = await db.pool.query(
        "SELECT data FROM pgboss.job WHERE name = 'invite-email' AND data->>'userId' = $1",
        [id],
      );
      expect(jobs.rows[0].data.organisationId).toBe(ORG);
      expect((await call('POST', '/people', await as('admin'), person)).status).toBe(409);
      expect(
        (await call('POST', '/people', await as('admin'), { email: 'nope', displayName: 'x' }))
          .status,
      ).toBe(400);
    });

    it('accepts an invitation by choosing a password, after which the link is dead', async () => {
      const id = await inviteSomeone('invitee@example.com');
      const deps = { mailer, deskHost: 'desk.example.com', microsoft: true };
      await withOrganisation(db.appPool, ORG, (client) => sendInviteEmail(client, id!, deps));
      const message = mailer.sent.at(-1)!;
      expect(message.to).toBe('invitee@example.com');
      expect(message.text).toContain('Sign in with Microsoft');
      const link = message.text.match(/\/welcome#token=([^\s]+)/)![1]!;
      expect(await isResetLinkUsable(db.appPool, link)).toBe(true);
      expect(await completePasswordReset(db.appPool, link, 'a-long-enough-password')).toEqual({
        ok: true,
      });
      const { rows } = await db.pool.query('SELECT status FROM users WHERE id = $1', [id]);
      expect(rows[0].status).toBe('active');
      expect(await isResetLinkUsable(db.appPool, link)).toBe(false);
      // Once accepted, a new invitation is refused.
      expect((await call('POST', `/people/${id}/invite`, await as('admin'))).status).toBe(409);
    });

    it('does not send a password reset to someone who has not accepted yet', async () => {
      const id = await inviteSomeone('waiting@example.com');
      const before = mailer.sent.length;
      await withOrganisation(db.appPool, ORG, (client) =>
        sendPasswordResetEmail(client, id, { mailer, deskHost: 'desk.example.com' }),
      );
      expect(mailer.sent.length).toBe(before);
      expect((await call('POST', `/people/${id}/invite`, await as('admin'))).status).toBe(204);
    });

    it('accepts an invitation when the person signs in with Microsoft', async () => {
      const id = await inviteSomeone('ms.person@example.com');
      const result = await app.get(AuthService).signInWithMicrosoft('ms.person@example.com', {});
      expect(result).not.toBeNull();
      const { rows } = await db.pool.query('SELECT status FROM users WHERE id = $1', [id]);
      expect(rows[0].status).toBe('active');
    });

    it('disables an account and signs the person out, but never your own', async () => {
      const admin = await as('admin');
      const johan = await as('johan');
      expect((await fetch(`${base}/auth/me`, { headers: { cookie: johan } })).status).toBe(200);
      const path = `/people/${users.get('johan')}/status`;
      expect((await call('POST', path, admin, { status: 'disabled' })).status).toBe(204);
      const after = await fetch(`${base}/auth/me`, { headers: { cookie: johan } });
      expect(after.status).toBe(401);
      expect(((await after.json()) as { message: string }).message).toBe(
        'This account is disabled. Please contact your administrator.',
      );
      // Signing in again says the same, once the password is right.
      await db.pool.query("UPDATE users SET password_hash = $1 WHERE email = 'johan@example.com'", [
        await hashPassword('johans-password-1'),
      ]);
      const login = (password: string) =>
        fetch(`${base}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'johan@example.com', password }),
        });
      const right = await login('johans-password-1');
      expect(right.status).toBe(401);
      expect(((await right.json()) as { code: string }).code).toBe('account_disabled');
      const wrong = (await (await login('wrong-password-1')).json()) as { code?: string };
      expect(wrong.code).toBeUndefined();
      expect(await app.get(AuthService).signInWithMicrosoft('johan@example.com', {})).toBe(
        'disabled',
      );
      expect((await call('POST', path, admin, { status: 'active' })).status).toBe(204);
      const self = `/people/${users.get('admin')}/status`;
      expect((await call('POST', self, admin, { status: 'disabled' })).status).toBe(403);
      // A manager can't lock or disable someone outside their branch, or a super admin.
      const zanele = `/people/${users.get('zanele')}/status`;
      expect((await call('POST', zanele, await as('lerato'), { status: 'disabled' })).status).toBe(
        403,
      );
      expect((await call('POST', self, await as('lerato'), { status: 'locked' })).status).toBe(403);
    });

    it('sets job titles for your own branch and below only', async () => {
      const admin = await as('admin');
      const lerato = await as('lerato');
      const title = (user: string) => `/people/${users.get(user)}/job-title`;
      expect((await call('PUT', title('admin'), admin, { jobTitle: ' CEO ' })).status).toBe(204);
      const listed = (await (await call('GET', '/people', lerato)).json()) as PersonView[];
      const ceo = listed.find((p) => p.id === users.get('admin'))!;
      expect(ceo.jobTitle).toBe('CEO');
      // A manager can't change a super admin's title, or someone outside their branch.
      expect(ceo.canTitle).toBe(false);
      expect((await call('PUT', title('admin'), lerato, { jobTitle: 'Boss' })).status).toBe(403);
      expect((await call('PUT', title('zanele'), lerato, { jobTitle: 'Boss' })).status).toBe(403);
      // They can for someone in their branch, and clear it again.
      expect((await call('PUT', title('johan'), lerato, { jobTitle: 'Technician' })).status).toBe(
        204,
      );
      expect((await call('PUT', title('johan'), lerato, { jobTitle: '' })).status).toBe(204);
      const { rows } = await db.pool.query('SELECT job_title FROM users WHERE id = $1', [
        users.get('johan'),
      ]);
      expect(rows[0]!.job_title).toBeNull();
      expect((await call('PUT', title('johan'), lerato, { jobTitle: 'x'.repeat(61) })).status).toBe(
        400,
      );
    });

    it('lets a manager lock and unlock someone in their branch, but not outside it', async () => {
      const lerato = await as('lerato');
      const johan = await as('johan');
      const path = `/people/${users.get('johan')}/status`;
      expect((await call('POST', path, lerato, { status: 'locked' })).status).toBe(204);
      expect((await fetch(`${base}/auth/me`, { headers: { cookie: johan } })).status).toBe(401);
      const listed = (await (await call('GET', '/people', lerato)).json()) as PersonView[];
      const row = listed.find((p) => p.id === users.get('johan'))!;
      expect(row.status).toBe('locked');
      expect(row.canLock).toBe(true);
      // Lerato works outside Field Services, so its manager can't lock her.
      expect(listed.find((p) => p.id === users.get('lerato'))!.canLock).toBe(false);
      const priya = await as('priya');
      expect(
        (await call('POST', `/people/${users.get('lerato')}/status`, priya, { status: 'locked' }))
          .status,
      ).toBe(403);
      expect((await call('POST', path, await as('anika'), { status: 'active' })).status).toBe(403);
      // Unlocking also clears a lockout from wrong passwords.
      await db.pool.query(
        "UPDATE users SET locked_until = now() + interval '1 hour' WHERE id = $1",
        [users.get('johan')],
      );
      expect((await call('POST', path, lerato, { status: 'active' })).status).toBe(204);
      const { rows } = await db.pool.query('SELECT status, locked_until FROM users WHERE id = $1', [
        users.get('johan'),
      ]);
      expect(rows[0]).toEqual({ status: 'active', locked_until: null });
      const audit = await db.pool.query(
        "SELECT action FROM audit_events WHERE target_id = $1 AND action LIKE 'user.%lock%' ORDER BY occurred_at",
        [users.get('johan')],
      );
      expect(audit.rows.map((r) => r.action)).toEqual(['user.locked', 'user.unlocked']);
    });

    it('lets a super admin change a name and email address', async () => {
      const path = `/people/${users.get('thabo')}`;
      expect((await call('PATCH', path, await as('lerato'), { displayName: 'Nope' })).status).toBe(
        403,
      );
      const admin = await as('admin');
      expect(
        (
          await call('PATCH', path, admin, {
            displayName: 'Thabo N.',
            email: 'Thabo.N@Example.com',
          })
        ).status,
      ).toBe(204);
      const { rows } = await db.pool.query('SELECT display_name, email FROM users WHERE id = $1', [
        users.get('thabo'),
      ]);
      expect(rows[0]).toEqual({ display_name: 'Thabo N.', email: 'thabo.n@example.com' });
      expect((await call('PATCH', path, admin, { email: 'anika@example.com' })).status).toBe(409);
      expect((await call('PATCH', path, admin, { email: 'not-an-email' })).status).toBe(400);
      await call('PATCH', path, admin, { displayName: 'Thabo Nkosi', email: 'thabo@example.com' });
    });

    it('lets a super admin send a password reset and reset someone’s authenticator', async () => {
      const admin = await as('admin');
      const anika = users.get('anika')!;
      expect(
        (await call('POST', `/people/${anika}/password-reset`, await as('lerato'))).status,
      ).toBe(403);
      expect((await call('POST', `/people/${anika}/password-reset`, admin)).status).toBe(204);
      const jobs = await db.pool.query(
        "SELECT 1 FROM pgboss.job WHERE name = 'password-reset-email' AND data->>'userId' = $1",
        [anika],
      );
      expect(jobs.rowCount).toBe(1);
      await db.pool.query(
        "UPDATE users SET totp_secret = 'x', totp_enabled_at = now() WHERE id = $1",
        [anika],
      );
      expect((await call('POST', `/people/${anika}/reset-mfa`, await as('lerato'))).status).toBe(
        403,
      );
      expect((await call('POST', `/people/${anika}/reset-mfa`, admin)).status).toBe(204);
      const { rows } = await db.pool.query(
        'SELECT totp_secret, totp_enabled_at FROM users WHERE id = $1',
        [anika],
      );
      expect(rows[0]).toEqual({ totp_secret: null, totp_enabled_at: null });
      expect((await call('POST', `/people/${users.get('admin')}/reset-mfa`, admin)).status).toBe(
        403,
      );
    });

    it('deletes an account for good, keeping past work as Former staff member', async () => {
      const id = users.get('sipho')!;
      const sipho = await as('sipho');
      const item = await db.pool.query(
        `INSERT INTO work_items (organisation_id, kind, subject, status, assignee_user_id,
                                 scheduled_start, scheduled_end)
         VALUES ($1, 'task', 'Open work', 'open', $2, now(), now() + interval '1 hour')
         RETURNING id`,
        [ORG, id],
      );
      const done = await db.pool.query(
        `INSERT INTO work_items (organisation_id, kind, subject, status, assignee_user_id, closed_at)
         VALUES ($1, 'task', 'Finished work', 'resolved', $2, now()) RETURNING id`,
        [ORG, id],
      );
      expect((await call('DELETE', `/people/${id}`, await as('lerato'))).status).toBe(403);
      const admin = await as('admin');
      expect((await call('DELETE', `/people/${users.get('admin')}`, admin)).status).toBe(403);
      expect((await call('DELETE', `/people/${id}`, admin)).status).toBe(204);

      const { rows } = await db.pool.query(
        'SELECT status, display_name, email, password_hash, totp_secret, deleted_at FROM users WHERE id = $1',
        [id],
      );
      expect(rows[0]).toMatchObject({
        status: 'deleted',
        display_name: 'Former staff member',
        email: `deleted-${id}@deleted.invalid`,
        password_hash: null,
        totp_secret: null,
      });
      expect(rows[0].deleted_at).not.toBeNull();
      for (const table of ['memberships', 'role_grants', 'recovery_codes']) {
        const left = await db.pool.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [id]);
        expect(left.rowCount, table).toBe(0);
      }
      expect((await fetch(`${base}/auth/me`, { headers: { cookie: sipho } })).status).toBe(401);
      // Open work goes back unassigned; finished work keeps them, shown as Former staff member.
      const open = await db.pool.query(
        'SELECT assignee_user_id, scheduled_start FROM work_items WHERE id = $1',
        [item.rows[0].id],
      );
      expect(open.rows[0]).toEqual({ assignee_user_id: null, scheduled_start: null });
      const history = await db.pool.query(
        'SELECT change FROM work_item_events WHERE work_item_id = $1 ORDER BY occurred_at',
        [item.rows[0].id],
      );
      expect(history.rows.map((r) => r.change)).toEqual(['assignee', 'scheduled']);
      const kept = await db.pool.query('SELECT assignee_user_id FROM work_items WHERE id = $1', [
        done.rows[0].id,
      ]);
      expect(kept.rows[0].assignee_user_id).toBe(id);
      // Gone from the people list, can't be changed or brought back, and can't sign in.
      const people = (await (await call('GET', '/people', admin)).json()) as PersonView[];
      expect(people.some((p) => p.id === id)).toBe(false);
      expect((await call('DELETE', `/people/${id}`, admin)).status).toBe(404);
      expect((await call('POST', `/people/${id}/status`, admin, { status: 'active' })).status).toBe(
        404,
      );
      expect(await app.get(AuthService).signInWithMicrosoft('sipho@example.com', {})).toBeNull();
      const audit = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'user.deleted' AND target_id = $1",
        [id],
      );
      expect(audit.rows[0].details).toEqual({ unassignedTickets: 1 });
    });

    it('lets super admins add others, but only with their own password and not their own removal', async () => {
      const admin = await as('admin');
      const PASSWORD = 'a-long-enough-password';
      await db.pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
        await hashPassword(PASSWORD),
        users.get('admin'),
      ]);
      const path = `/people/${users.get('thabo')}/global-admin`;
      const wrong = await call('POST', path, admin, { globalAdmin: true, password: 'wrong' });
      expect(wrong.status).toBe(403);
      expect(
        (await call('POST', path, admin, { globalAdmin: true, password: PASSWORD })).status,
      ).toBe(204);
      expect(
        (await call('POST', path, admin, { globalAdmin: false, password: PASSWORD })).status,
      ).toBe(204);
      const self = `/people/${users.get('admin')}/global-admin`;
      expect(
        (await call('POST', self, admin, { globalAdmin: false, password: PASSWORD })).status,
      ).toBe(403);
      expect(
        (
          await call('POST', path, await as('lerato'), {
            globalAdmin: true,
            password: PASSWORD,
          })
        ).status,
      ).toBe(403);
    });
    it('does not let C-level take over a super admin, or anyone else’s sign-in', async () => {
      const thabo = users.get('thabo')!;
      const before = await db.pool.query(
        "SELECT 1 FROM role_grants WHERE user_id = $1 AND role = 'c_level'",
        [thabo],
      );
      if (!before.rowCount) {
        await db.pool.query(
          `INSERT INTO role_grants (organisation_id, user_id, node_id, role)
           SELECT organisation_id, id, NULL, 'c_level' FROM users WHERE id = $1`,
          [thabo],
        );
      }
      const cLevel = await as('thabo');
      for (const target of [users.get('admin')!, users.get('anika')!]) {
        const refused = [
          await call('PATCH', `/people/${target}`, cLevel, { email: 'evil@attacker.example' }),
          await call('POST', `/people/${target}/password-reset`, cLevel, {}),
          await call('POST', `/people/${target}/reset-mfa`, cLevel, {}),
        ];
        expect(refused.map((r) => r.status)).toEqual([403, 403, 403]);
      }
      if (!before.rowCount) {
        await db.pool.query("DELETE FROM role_grants WHERE user_id = $1 AND role = 'c_level'", [
          thabo,
        ]);
      }
    });

    it('signs a person out and tells the old address when their email changes', async () => {
      const anika = users.get('anika')!;
      const { rows } = await db.pool.query('SELECT email FROM users WHERE id = $1', [anika]);
      const old = rows[0].email as string;
      const theirs = await as('anika');
      const admin = await as('admin');
      expect(
        (await call('PATCH', `/people/${anika}`, admin, { email: 'anika.new@example.com' })).status,
      ).toBe(204);
      expect((await fetch(`${base}/auth/me`, { headers: { cookie: theirs } })).status).toBe(401);
      const jobs = await db.pool.query(
        "SELECT data->>'oldEmail' AS old FROM pgboss.job WHERE name = 'email-changed-email' AND data->>'userId' = $1",
        [anika],
      );
      expect(jobs.rows).toEqual([{ old }]);
      await db.pool.query('UPDATE users SET email = $1 WHERE id = $2', [old, anika]);
    });

    it('asks for the password again before taking over a super admin sign-in', async () => {
      const admin = await as('admin');
      const PASSWORD = 'a-long-enough-password';
      await db.pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
        await hashPassword(PASSWORD),
        users.get('admin'),
      ]);
      await db.pool.query(
        "INSERT INTO role_grants (organisation_id, user_id, node_id, role) SELECT organisation_id, id, NULL, 'global_admin' FROM users WHERE id = $1",
        [users.get('thabo')],
      );
      const thabo = users.get('thabo');
      const attempts: Array<[string, string, Record<string, unknown>]> = [
        ['PATCH', `/people/${thabo}`, { email: 'thabo.new@example.com' }],
        ['POST', `/people/${thabo}/password-reset`, {}],
        ['POST', `/people/${thabo}/reset-mfa`, {}],
      ];
      for (const [method, path, body] of attempts) {
        // Each route gets its own five tries.
        await db.pool.query(
          "DELETE FROM audit_events WHERE action = 'global_admin.confirm_failed'",
        );
        expect((await call(method, path, admin, body)).status, `${path} no password`).toBe(403);
        expect(
          (await call(method, path, admin, { ...body, password: 'wrong' })).status,
          `${path} wrong`,
        ).toBe(403);
        expect(
          (await call(method, path, admin, { ...body, password: PASSWORD })).status,
          `${path} right`,
        ).toBe(204);
      }
      // A name change, or a person who is not a super admin, needs no confirmation.
      expect(
        (await call('PATCH', `/people/${thabo}`, admin, { displayName: 'Thabo M' })).status,
      ).toBe(204);
      expect((await call('POST', `/people/${users.get('anika')}/reset-mfa`, admin)).status).toBe(
        204,
      );
    });

    it('confirms a Microsoft session with Microsoft even when the account has a password', async () => {
      const admin = await as('admin');
      const PASSWORD = 'a-long-enough-password';
      await db.pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
        await hashPassword(PASSWORD),
        users.get('admin'),
      ]);
      await db.pool.query("UPDATE sessions SET auth_method = 'microsoft' WHERE user_id = $1", [
        users.get('admin'),
      ]);
      expect(await (await call('GET', '/confirm-method', admin)).json()).toEqual({
        method: 'microsoft',
        fresh: false,
      });
      const path = `/people/${users.get('thabo')}/global-admin`;
      expect(
        (await call('POST', path, admin, { globalAdmin: true, password: PASSWORD })).status,
      ).toBe(403);
      // The list flags an account that has a password and has signed in with Microsoft.
      await db.pool.query(
        'INSERT INTO audit_events (organisation_id, action, actor_user_id, details) SELECT organisation_id, \'sign_in.succeeded\', id, \'{"method":"microsoft"}\' FROM users WHERE id = $1',
        [users.get('admin')],
      );
      const list = (await (await call('GET', '/people', admin)).json()) as Array<{
        id: string;
        signsInBothWays: boolean;
      }>;
      expect(list.find((p) => p.id === users.get('admin'))?.signsInBothWays).toBe(true);
      await db.pool.query("UPDATE sessions SET auth_method = 'password' WHERE user_id = $1", [
        users.get('admin'),
      ]);
    });

    it('asks a Microsoft-only super admin for a fresh Microsoft sign-in, once', async () => {
      const admin = await as('admin');
      await db.pool.query('UPDATE users SET password_hash = NULL WHERE id = $1', [
        users.get('admin'),
      ]);
      const path = `/people/${users.get('thabo')}/global-admin`;
      const info = await (await call('GET', '/confirm-method', admin)).json();
      expect(info).toEqual({ method: 'microsoft', fresh: false });
      expect((await call('POST', path, admin, { globalAdmin: true })).status).toBe(403);
      await db.pool.query('UPDATE sessions SET reauth_at = now() WHERE user_id = $1', [
        users.get('admin'),
      ]);
      expect(await (await call('GET', '/confirm-method', admin)).json()).toEqual({
        method: 'microsoft',
        fresh: true,
      });
      expect((await call('POST', path, admin, { globalAdmin: true })).status).toBe(204);
      // Used up: the next step needs another sign-in.
      expect((await call('POST', path, admin, { globalAdmin: false })).status).toBe(403);
      await db.pool.query(
        "UPDATE sessions SET reauth_at = now() - interval '6 minutes' WHERE user_id = $1",
        [users.get('admin')],
      );
      expect((await call('POST', path, admin, { globalAdmin: false })).status).toBe(403);
      await db.pool.query("DELETE FROM role_grants WHERE user_id = $1 AND role = 'global_admin'", [
        users.get('thabo'),
      ]);
    });
  });

  describe('sign-out after inactivity', () => {
    const blank = {
      global_admin: null,
      c_level: null,
      executive: null,
      lead: null,
      team_lead: null,
      coordinator: null,
      member: null,
    };

    it('lets only super admins see and change the time per role, and records changes', async () => {
      const admin = await as('admin');
      const start = await call('GET', '/idle-timeouts', admin);
      expect(start.status).toBe(200);
      expect(await start.json()).toEqual({ defaultMinutes: 480, roles: blank });

      for (const name of ['lerato', 'thabo', 'anika']) {
        const cookie = await as(name);
        expect((await call('GET', '/idle-timeouts', cookie)).status, name).toBe(403);
        expect(
          (await call('PUT', '/idle-timeouts', cookie, { roles: { ...blank, member: 60 } })).status,
          name,
        ).toBe(403);
      }

      const saved = await call('PUT', '/idle-timeouts', admin, {
        roles: { ...blank, global_admin: 10, member: 45 },
      });
      expect(saved.status).toBe(200);
      expect(((await saved.json()) as { roles: unknown }).roles).toEqual({
        ...blank,
        global_admin: 10,
        member: 45,
      });
      const { rows } = await db.pool.query(
        `SELECT details FROM audit_events WHERE action = 'idle_timeout.changed'
         ORDER BY details->>'idleRole'`,
      );
      expect(rows.map((r) => r.details)).toEqual([
        { idleRole: 'global_admin', from: '480 min (default)', to: '10 min' },
        { idleRole: 'member', from: '480 min (default)', to: '45 min' },
      ]);

      // Too short, too long, or not whole minutes: refused.
      for (const minutes of [4, 1441, 7.5]) {
        const res = await call('PUT', '/idle-timeouts', admin, {
          roles: { ...blank, lead: minutes },
        });
        expect(res.status, String(minutes)).toBe(400);
      }

      // Blank goes back to the default.
      await call('PUT', '/idle-timeouts', admin, { roles: blank });
      const back = await call('GET', '/idle-timeouts', admin);
      expect(((await back.json()) as { roles: unknown }).roles).toEqual(blank);
    });
  });

  describe('team size for coordinators', () => {
    it('lets everyone read it and only super admins change it', async () => {
      const read = await fetch(`${base}/tree-settings`, { headers: { cookie: await as('anika') } });
      expect(await read.json()).toEqual({ coordinatorTeamSize: 10 });
      const lerato = await as('lerato');
      expect((await call('PUT', '/tree-settings', lerato, { coordinatorTeamSize: 5 })).status).toBe(
        403,
      );
      const admin = await as('admin');
      for (const bad of [0, 1001, 2.5]) {
        expect(
          (await call('PUT', '/tree-settings', admin, { coordinatorTeamSize: bad })).status,
        ).toBe(400);
      }
      const saved = await call('PUT', '/tree-settings', admin, { coordinatorTeamSize: 12 });
      expect(await saved.json()).toEqual({ coordinatorTeamSize: 12 });
      const { rows } = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'tree_settings.changed'",
      );
      expect(rows.map((r) => r.details)).toEqual([
        { setting: 'coordinatorTeamSize', from: '10', to: '12' },
      ]);
      await call('PUT', '/tree-settings', admin, { coordinatorTeamSize: 10 });
    });
  });

  describe('the tree', () => {
    it('lets a lead add teams inside their branch, but not at the top level', async () => {
      const lerato = await as('lerato'); // lead of Support
      const inBranch = await call('POST', '/tree', lerato, {
        parentId: nodes.get('Support'),
        kind: 'team',
        name: 'Tier 2',
      });
      expect(inBranch.status).toBe(201);
      const tier2 = (await inBranch.json()) as TreeNodeView;
      expect(tier2.parentId).toBe(nodes.get('Support'));
      nodes.set('Tier 2', tier2.id);
      const top = { kind: 'division', name: 'Sales' };
      expect((await call('POST', '/tree', lerato, top)).status).toBe(403);
      expect((await call('POST', '/tree', lerato, { ...top, parentId: null })).status).toBe(403);
      const outside = { parentId: nodes.get('Projects'), kind: 'team', name: 'X' };
      expect((await call('POST', '/tree', lerato, outside)).status).toBe(403);
      expect((await call('POST', '/tree', await as('admin'), top)).status).toBe(201);
    });

    it('lets a lead rename nodes below them, but not their own node', async () => {
      const lerato = await as('lerato');
      const rename = (node: string) =>
        call('PATCH', `/tree/${nodes.get(node)}`, lerato, { name: `${node} (renamed)` });
      expect((await rename('Service Desk')).status).toBe(204);
      expect((await rename('Support')).status).toBe(403);
      expect((await rename('Projects')).status).toBe(403);
      await call('PATCH', `/tree/${nodes.get('Service Desk')}`, lerato, { name: 'Service Desk' });
    });

    it('keeps the executive role for C-level and super admins to give', async () => {
      const res = await call(
        'POST',
        `/tree/${nodes.get('Service Desk')}/roles`,
        await as('lerato'),
        {
          userId: users.get('anika'),
          role: 'executive',
        },
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { message: string }).message).toContain('C-level');
    });

    it('lets a lead choose leads and coordinators below them, but not for their own node', async () => {
      const lerato = await as('lerato');
      // One place at a time: Anika stops being a member while she coordinates.
      await db.pool.query('DELETE FROM memberships WHERE user_id = $1', [users.get('anika')]);
      const grant = (node: string) =>
        call('POST', `/tree/${nodes.get(node)}/roles`, lerato, {
          userId: users.get('anika'),
          role: 'coordinator',
        });
      expect((await grant('Service Desk')).status).toBe(204);
      expect((await grant('Support')).status).toBe(403);
      expect((await grant('Onboarding')).status).toBe(403);
      const anika = await as('anika');
      const summary = (await fetch(`${base}/access/me`, { headers: { cookie: anika } }).then((r) =>
        r.json(),
      )) as AccessSummary;
      expect(summary.nodes[nodes.get('Service Desk')!]).toEqual([
        'tickets.assign',
        'tickets.work',
        'responses.manage',
      ]);
      const revoke = `/tree/${nodes.get('Service Desk')}/roles/coordinator/${users.get('anika')}`;
      expect((await call('DELETE', revoke, lerato)).status).toBe(204);
      await db.pool.query(
        'INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)',
        [ORG, users.get('anika'), nodes.get('Service Desk')],
      );
    });

    it('lets a lead manage members in their branch only', async () => {
      const lerato = await as('lerato');
      const newcomer = await inviteSomeone('newcomer@example.com');
      const add = (node: string, cookie: string) =>
        call('POST', `/tree/${nodes.get(node)}/members`, cookie, { userId: newcomer });
      expect((await add('Onboarding', lerato)).status).toBe(403);
      expect((await add('Tier 2', await as('zanele'))).status).toBe(403);
      expect((await add('Tier 2', lerato)).status).toBe(204);
      expect((await add('Tier 2', lerato)).status).toBe(204);
      const remove = `/tree/${nodes.get('Tier 2')}/members/${newcomer}`;
      expect((await call('DELETE', remove, lerato)).status).toBe(204);
    });

    it('keeps each person in one team or department at a time', async () => {
      const admin = await as('admin');
      const add = (node: string, user: string) =>
        call('POST', `/tree/${nodes.get(node)}/members`, admin, { userId: users.get(user) });
      // Johan is already in Field Services.
      const res = await add('Tier 2', 'johan');
      expect(res.status).toBe(409);
      expect(((await res.json()) as { message: string }).message).toContain('Field Services');
      const { rowCount } = await db.pool.query('SELECT 1 FROM memberships WHERE user_id = $1', [
        users.get('johan'),
      ]);
      expect(rowCount).toBe(1);
    });

    it('allows only one team lead per team', async () => {
      const admin = await as('admin');
      const first = await inviteSomeone('lead-one@example.com');
      const second = await inviteSomeone('lead-two@example.com');
      const grant = (userId: string) =>
        call('POST', `/tree/${nodes.get('Field Services')}/roles`, admin, {
          userId,
          role: 'team_lead',
        });
      expect((await grant(first)).status).toBe(204);
      expect((await grant(first)).status).toBe(204);
      expect((await grant(second)).status).toBe(409);
      const revoke = (userId: string) =>
        call('DELETE', `/tree/${nodes.get('Field Services')}/roles/team_lead/${userId}`, admin);
      expect((await revoke(first)).status).toBe(204);
      expect((await grant(second)).status).toBe(204);
      expect((await revoke(second)).status).toBe(204);
    });

    it('gives each person one place at a time, at any level', async () => {
      const admin = await as('admin');
      // Johan is a member of Field Services, so he can't also lead it, or join C-level.
      const lead = await call('POST', `/tree/${nodes.get('Field Services')}/roles`, admin, {
        userId: users.get('johan'),
        role: 'team_lead',
      });
      expect(lead.status).toBe(409);
      expect(((await lead.json()) as { message: string }).message).toContain(
        'already in Field Services',
      );
      const cLevel = (userId: string, on: boolean, cookie = admin) =>
        call('POST', `/people/${userId}/c-level`, cookie, { cLevel: on });
      expect((await cLevel(users.get('johan')!, true)).status).toBe(409);

      // Someone in C-level holds nothing else.
      const boss = await inviteSomeone('boss@example.com');
      expect((await cLevel(boss, true)).status).toBe(204);
      expect((await cLevel(boss, true)).status).toBe(204);
      const coordinate = await call('POST', `/tree/${nodes.get('Support')}/roles`, admin, {
        userId: boss,
        role: 'coordinator',
      });
      expect(((await coordinate.json()) as { message: string }).message).toContain('in C-level');
      // Managers can't change C-level.
      expect((await cLevel(boss, false, await as('lerato'))).status).toBe(403);
      expect((await cLevel(boss, false)).status).toBe(204);
      expect(
        (
          await call('POST', `/tree/${nodes.get('Support')}/roles`, admin, {
            userId: boss,
            role: 'coordinator',
          })
        ).status,
      ).toBe(204);
      await call('DELETE', `/tree/${nodes.get('Support')}/roles/coordinator/${boss}`, admin);
    });

    it('lets only super admins move part of the tree, never inside itself', async () => {
      const admin = await as('admin');
      const move = (node: string, parentId: string | null, cookie = admin) =>
        call('PATCH', `/tree/${nodes.get(node)}/parent`, cookie, { parentId });
      const created = await call('POST', '/tree', admin, {
        kind: 'division',
        name: 'Managed Services',
      });
      const division = ((await created.json()) as { id: string }).id;
      const toDivision = (cookie = admin) =>
        call('PATCH', `/tree/${nodes.get('Projects')}/parent`, cookie, { parentId: division });
      expect((await toDivision(await as('lerato'))).status).toBe(403);
      expect((await toDivision()).status).toBe(204);
      const { rows } = await db.pool.query('SELECT parent_id FROM tree_nodes WHERE id = $1', [
        nodes.get('Projects'),
      ]);
      expect(rows[0].parent_id).toBe(division);
      // Not inside itself or below itself.
      expect((await move('Projects', nodes.get('Onboarding')!)).status).toBe(409);
      expect((await move('Projects', nodes.get('Projects')!)).status).toBe(409);
      expect(
        (
          await call('PATCH', `/tree/${division}/parent`, admin, {
            parentId: nodes.get('Onboarding'),
          })
        ).status,
      ).toBe(409);
      const { rows: audit } = await db.pool.query(
        "SELECT details FROM audit_events WHERE action = 'node.moved' ORDER BY occurred_at DESC LIMIT 1",
      );
      expect(audit[0].details).toEqual({ name: 'Projects', from: null, to: 'Managed Services' });
      // The order is fixed: a department can't go to the top, a division can't go under a team.
      expect((await move('Projects', null)).status).toBe(400);
      await db.pool.query('UPDATE tree_nodes SET parent_id = NULL WHERE id = $1', [
        nodes.get('Projects'),
      ]);
      await call('DELETE', `/tree/${division}`, admin);
    });

    it('keeps the fixed order: division, department, team', async () => {
      const admin = await as('admin');
      const add = (parentId: string | null, kind: string) =>
        call('POST', '/tree', admin, { parentId, kind, name: `Order ${kind}` });
      // Support is a department here: no division or department under it, and no team at the top.
      expect((await add(nodes.get('Support')!, 'division')).status).toBe(400);
      expect((await add(nodes.get('Support')!, 'department')).status).toBe(400);
      expect((await add(null, 'team')).status).toBe(400);
      expect((await add(null, 'department')).status).toBe(400);
      // Nothing goes under a team.
      expect((await add(nodes.get('Service Desk')!, 'team')).status).toBe(400);
      const division = (await (await add(null, 'division')).json()) as { id: string };
      const dept = await add(division.id, 'department');
      expect(dept.status).toBe(201);
      expect((await add(division.id, 'team')).status).toBe(400);
      const deptId = ((await dept.json()) as { id: string }).id;
      expect((await add(deptId, 'team')).status).toBe(201);
      // Moving follows the same order: a team can't go under a division.
      expect(
        (
          await call('PATCH', `/tree/${nodes.get('Service Desk')}/parent`, admin, {
            parentId: division.id,
          })
        ).status,
      ).toBe(400);
      await db.pool.query("DELETE FROM tree_nodes WHERE name LIKE 'Order %'");
    });

    it('removes only empty nodes', async () => {
      const admin = await as('admin');
      expect((await call('DELETE', `/tree/${nodes.get('Service Desk')}`, admin)).status).toBe(409);
      expect((await call('DELETE', `/tree/${nodes.get('Tier 2')}`, admin)).status).toBe(204);
      const { rowCount } = await db.pool.query('SELECT 1 FROM tree_nodes WHERE id = $1', [
        nodes.get('Tier 2'),
      ]);
      expect(rowCount).toBe(0);
    });

    it('rejects bad input without leaking errors', async () => {
      const admin = await as('admin');
      expect((await call('POST', '/tree', admin, { kind: 'team' })).status).toBe(400);
      const members = `/tree/${nodes.get('Support')}/members`;
      expect((await call('POST', members, admin, { userId: 'nope' })).status).toBe(400);
      expect(
        (await call('POST', members, admin, { userId: '00000000-0000-4000-8000-000000000009' }))
          .status,
      ).toBe(404);
      expect((await call('DELETE', '/tree/not-a-uuid', admin)).status).toBe(403);
    });
  });

  async function inviteSomeone(email: string): Promise<string> {
    const res = await call('POST', '/people', await as('admin'), {
      email,
      displayName: email.split('@')[0],
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
});
