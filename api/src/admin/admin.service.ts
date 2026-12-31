import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  AuditAction,
  NodeKind,
  NodeRole,
  PersonView,
  TreeNodeView,
  UserStatus,
  DesktopDeviceView,
} from '@supportmain/shared';
import { childKinds } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import { FORMER_STAFF } from '../audit/mask';
import { clearAllFailures } from '../auth/lockout';
import { resetMfa } from '../auth/mfa.service';
import { verifyPassword } from '../auth/passwords';
import { RESET_COOLDOWN_SECONDS } from '../auth/password-reset';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { sendOrganisationJob, sendOrganisationJobOnce } from '../jobs/jobs';
import { recordChanges } from '../tickets/history';
import { DEVICE_ONLINE_MS } from '../presence/presence';
import { JOB_QUEUE } from '../jobs/jobs.module';
import { QUEUES } from '../jobs/queue';

const NO_PERMISSION = 'You do not have permission to do that.';

type PersonRow = Omit<PersonView, 'canLock' | 'canTitle'>;

const ASSIGNMENT_LABELS: Record<string, string> = {
  executive: 'an executive',
  lead: 'the manager',
  team_lead: 'the team lead',
  coordinator: 'a coordinator',
};

/**
 * Whether someone can lock or disable a person: a global
 * admin can for anyone but themselves; a manager can for people who work only inside their
 * branch, and never for a super admin.
 */
export function canLockPerson(access: Access, actorId: string, person: PersonRow): boolean {
  if (person.id === actorId || person.status === 'invited' || person.status === 'deleted') {
    return false;
  }
  if (access.globalAdmin) return true;
  if (person.globalAdmin) return false;
  if (access.cLevel) return true;
  if (person.cLevel) return false;
  const nodes = [...person.memberOf, ...person.roles.map((r) => r.nodeId)];
  return nodes.length > 0 && nodes.every((node) => access.can('people.manage', node));
}

/**
 * Whether the viewer may set a person's job title: the same branch rule as locking (global
 * admins anyone, C-level anyone but a super admin, everyone else only people who sit wholly
 * inside their own branch, so never an executive's or C-level's), and the same rule applies to your own title.
 */
export function canTitlePerson(access: Access, person: PersonRow): boolean {
  if (person.status === 'deleted') return false;
  if (access.globalAdmin) return true;
  if (person.globalAdmin) return false;
  if (access.cLevel) return true;
  if (person.cLevel) return false;
  const nodes = [...person.memberOf, ...person.roles.map((r) => r.nodeId)];
  return nodes.length > 0 && nodes.every((node) => access.can('people.manage', node));
}

/**
 * The admin screens' work: people, the management tree, memberships and role grants.
 * The PermissionGuard has already checked the basic permission; the extra rules here are:
 *
 * - Renaming or removing a node, or choosing its leads and coordinators, needs tree.manage
 *   on the node above it (a super admin for top-level nodes). So a lead runs everything
 *   below their node, but cannot remove their own node or change who leads it.
 * - A node can only be removed once it is empty.
 * - Nobody can disable themselves or take away their own super admin role, so there is
 *   always at least one super admin.
 */
@Injectable()
export class AdminService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(JOB_QUEUE) private readonly boss: PgBoss,
  ) {}

  private run<T>(organisationId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, organisationId, work);
  }

  private log(
    client: PoolClient,
    s: ActiveSession,
    action: AuditAction,
    target: { type: 'user' | 'node'; id: string } | null,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return recordAudit(client, s.organisationId, {
      action,
      ...actorOf(s),
      targetType: target?.type,
      targetId: target?.id ?? null,
      details,
    });
  }

  private async nodeName(client: PoolClient, nodeId: string): Promise<string | null> {
    const { rows } = await client.query<{ name: string }>(
      'SELECT name FROM tree_nodes WHERE id = $1',
      [nodeId],
    );
    return rows[0]?.name ?? null;
  }

  people(
    s: ActiveSession,
    access: Access,
    action: 'people.viewed' | 'teams.viewed' = 'people.viewed',
  ): Promise<PersonView[]> {
    return this.run(s.organisationId, async (client) => {
      // The list holds personal information (names and email addresses), so POPIA wants a
      // record of who looked at it.
      await recordAudit(client, s.organisationId, { action, ...actorOf(s) });
      const { rows } = await client.query<PersonRow>(
        `SELECT u.id, u.email, u.display_name AS "displayName", u.status,
                EXISTS (SELECT 1 FROM role_grants g
                        WHERE g.user_id = u.id AND g.role = 'global_admin') AS "globalAdmin",
                EXISTS (SELECT 1 FROM role_grants g
                        WHERE g.user_id = u.id AND g.role = 'c_level') AS "cLevel",
                COALESCE((SELECT array_agg(m.node_id::text ORDER BY m.node_id)
                          FROM memberships m WHERE m.user_id = u.id), '{}') AS "memberOf",
                COALESCE((SELECT json_agg(json_build_object('role', g.role, 'nodeId', g.node_id)
                                          ORDER BY g.role, g.node_id)
                          FROM role_grants g
                          WHERE g.user_id = u.id AND g.node_id IS NOT NULL), '[]') AS roles,
                u.job_title AS "jobTitle",
                (u.password_hash IS NOT NULL AND EXISTS (
                   SELECT 1 FROM audit_events a
                   WHERE a.actor_user_id = u.id AND a.action = 'sign_in.succeeded'
                     AND a.details->>'method' = 'microsoft')) AS "signsInBothWays"
         FROM users u WHERE u.status <> 'deleted' ORDER BY u.display_name, u.email`,
      );
      return rows.map((p) => ({
        ...p,
        canLock: canLockPerson(access, s.userId, p),
        canTitle: canTitlePerson(access, p),
        // How someone signs in is only for super admins to see.
        signsInBothWays: access.globalAdmin && p.signsInBothWays,
      }));
    });
  }

  /**
   * The people in the read-only organogram every staff member may open:
   * names, job titles and places only. No email addresses, sign-in details or disabled accounts,
   * and nothing about who may lock or title whom.
   */
  organogramPeople(s: ActiveSession): Promise<PersonView[]> {
    return this.run(s.organisationId, async (client) => {
      await recordAudit(client, s.organisationId, { action: 'teams.viewed', ...actorOf(s) });
      const { rows } = await client.query<PersonView>(
        `SELECT u.id, '' AS email, u.display_name AS "displayName", 'active' AS status,
                false AS "globalAdmin",
                EXISTS (SELECT 1 FROM role_grants g
                        WHERE g.user_id = u.id AND g.role = 'c_level') AS "cLevel",
                COALESCE((SELECT array_agg(m.node_id::text ORDER BY m.node_id)
                          FROM memberships m WHERE m.user_id = u.id), '{}') AS "memberOf",
                COALESCE((SELECT json_agg(json_build_object('role', g.role, 'nodeId', g.node_id)
                                          ORDER BY g.role, g.node_id)
                          FROM role_grants g
                          WHERE g.user_id = u.id AND g.node_id IS NOT NULL), '[]') AS roles,
                false AS "canLock", u.job_title AS "jobTitle", false AS "canTitle",
                false AS "signsInBothWays"
         FROM users u WHERE u.status NOT IN ('deleted', 'disabled')
           AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
                OR EXISTS (SELECT 1 FROM role_grants g
                           WHERE g.user_id = u.id AND (g.node_id IS NOT NULL OR g.role = 'c_level')))
         ORDER BY u.display_name`,
      );
      return rows;
    });
  }

  async invite(s: ActiveSession, email: string, displayName: string): Promise<{ id: string }> {
    const id = await this.run(s.organisationId, async (client) => {
      const existing = await client.query('SELECT 1 FROM users WHERE email = $1', [email]);
      if (existing.rowCount)
        throw new ConflictException('Someone with that email address already has an account.');
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO users (organisation_id, email, display_name, status)
         VALUES ($1, $2, $3, 'invited') RETURNING id`,
        [s.organisationId, email, displayName],
      );
      const id = rows[0]!.id;
      await this.log(client, s, 'user.invited', { type: 'user', id }, { email });
      return id;
    });
    await sendOrganisationJob(this.boss, QUEUES.inviteEmail, s.organisationId, { userId: id });
    return { id };
  }

  async resendInvite(s: ActiveSession, userId: string): Promise<void> {
    await this.run(s.organisationId, async (client) => {
      if ((await this.status(client, userId)) !== 'invited') {
        throw new ConflictException('This person has already accepted their invitation.');
      }
      await this.log(client, s, 'user.invitation_resent', { type: 'user', id: userId });
    });
    await sendOrganisationJob(this.boss, QUEUES.inviteEmail, s.organisationId, { userId });
  }

  /**
   * Locks, disables or brings back an account. Locking and disabling sign the person out
   * everywhere; bringing them back also clears any lockout from wrong passwords.
   */
  setStatus(
    s: ActiveSession,
    access: Access,
    userId: string,
    status: 'active' | 'locked' | 'disabled',
  ): Promise<void> {
    if (userId === s.userId) {
      throw new ForbiddenException('You cannot lock or disable your own account.');
    }
    return this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (person.status === 'invited') {
        throw new ConflictException('This person has not accepted their invitation yet.');
      }
      if (person.status === 'deleted') throw new NotFoundException('That person does not exist.');
      if (!canLockPerson(access, s.userId, person)) throw new ForbiddenException(NO_PERMISSION);
      if (person.status === status) return;
      await client.query(
        status === 'active'
          ? "UPDATE users SET status = 'active', failed_sign_ins = 0, locked_until = NULL WHERE id = $1"
          : 'UPDATE users SET status = $2 WHERE id = $1',
        status === 'active' ? [userId] : [userId, status],
      );
      if (status === 'active') await clearAllFailures(client, userId);
      if (status !== 'active') {
        await client.query(
          'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
          [userId],
        );
        await client.query(
          `UPDATE desktop_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId],
        );
        await client.query('DELETE FROM desktop_pair_codes WHERE user_id = $1', [userId]);
      }
      const action: AuditAction =
        status === 'locked'
          ? 'user.locked'
          : status === 'disabled'
            ? 'user.disabled'
            : person.status === 'locked'
              ? 'user.unlocked'
              : 'user.enabled';
      await this.log(client, s, action, { type: 'user', id: userId });
    });
  }

  /** Changes a person's name or email address. Super admins only. */
  async updatePerson(
    s: ActiveSession,
    userId: string,
    changes: { displayName?: string; email?: string },
    password = '',
  ): Promise<void> {
    if (changes.email !== undefined) await this.confirmIfSuperAdmin(s, userId, password);
    let oldEmail: string | null = null;
    let reinvite = false;
    await this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (person.status === 'deleted') throw new NotFoundException('That person does not exist.');
      const fields: string[] = [];
      if (changes.email !== undefined && changes.email !== person.email.toLowerCase()) {
        const taken = await client.query('SELECT 1 FROM users WHERE email = $1 AND id <> $2', [
          changes.email,
          userId,
        ]);
        if (taken.rowCount) {
          throw new ConflictException('Someone with that email address already has an account.');
        }
        await client.query('UPDATE users SET email = $1 WHERE id = $2', [changes.email, userId]);
        // Whatever was open or sent under the old address stops working.
        await client.query(
          `UPDATE sessions SET revoked_at = now()
           WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
          [userId, s.sessionId],
        );
        await client.query(
          'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
          [userId],
        );
        await client.query(
          'UPDATE desktop_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
          [userId],
        );
        await client.query('DELETE FROM desktop_pair_codes WHERE user_id = $1', [userId]);
        // Someone only invited so far has no account to warn about.
        // Their invitation went to the old address and no longer works: send a new one.
        if (person.status === 'invited') reinvite = true;
        else oldEmail = person.email;
        fields.push('email');
      }
      if (changes.displayName !== undefined && changes.displayName !== person.displayName) {
        await client.query('UPDATE users SET display_name = $1 WHERE id = $2', [
          changes.displayName,
          userId,
        ]);
        fields.push('name');
      }
      // Which fields changed, not the values: the log should not collect more personal data.
      if (fields.length)
        await this.log(client, s, 'user.updated', { type: 'user', id: userId }, { fields });
    });
    if (reinvite) {
      await sendOrganisationJob(this.boss, QUEUES.inviteEmail, s.organisationId, { userId });
    }
    // The old address is told, so a change its owner didn't expect is noticed.
    if (oldEmail) {
      await sendOrganisationJob(this.boss, QUEUES.emailChangedEmail, s.organisationId, {
        userId,
        oldEmail,
      });
    }
  }

  /** Emails the person a password reset link, as if they had asked for one. */
  async sendPasswordReset(s: ActiveSession, userId: string, password = ''): Promise<void> {
    await this.confirmIfSuperAdmin(s, userId, password);
    await this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (person.status !== 'active') {
        throw new ConflictException('Only an active account can be sent a password reset.');
      }
      await this.log(client, s, 'user.password_reset_sent', { type: 'user', id: userId });
    });
    await sendOrganisationJobOnce(
      this.boss,
      QUEUES.passwordResetEmail,
      s.organisationId,
      { userId, byAdmin: true },
      `password-reset-admin:${userId}`,
      RESET_COOLDOWN_SECONDS,
    );
  }

  /** Turns off the person's authenticator app and signs them out, so they set it up again. */
  async resetPersonMfa(s: ActiveSession, userId: string, password = ''): Promise<void> {
    if (userId === s.userId) {
      throw new ForbiddenException('Reset your own authenticator from your account page.');
    }
    await this.confirmIfSuperAdmin(s, userId, password);
    return this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (person.status === 'deleted') throw new NotFoundException('That person does not exist.');
      await resetMfa(client, userId, s.userId);
    });
  }

  /**
   * Deletes an account for good. Super admins only.
   * The row stays so their past tickets, notes and time keep working, but it shows as
   * "Former staff member", and their email, password, authenticator, sessions, teams and
   * roles are erased. Open tickets assigned to them go back to their team unassigned.
   * It can't be undone: someone who comes back gets a new account.
   */
  deletePerson(s: ActiveSession, userId: string): Promise<void> {
    if (userId === s.userId) throw new ForbiddenException('You cannot delete your own account.');
    return this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (person.status === 'deleted') throw new NotFoundException('That person does not exist.');
      const open = await client.query<{
        id: string;
        scheduled_start: string | null;
        scheduled_end: string | null;
      }>(
        `UPDATE work_items w SET assignee_user_id = NULL, scheduled_start = NULL, scheduled_end = NULL,
               schedule_on_site = false, schedule_remind_minutes = NULL, schedule_reminded_for = NULL
         FROM work_items old
         WHERE old.id = w.id AND w.assignee_user_id = $1
           AND w.status NOT IN ('resolved', 'closed_no_response', 'merged', 'cancelled')
         RETURNING w.id, old.scheduled_start, old.scheduled_end`,
        [userId],
      );
      for (const item of open.rows) {
        await recordChanges(client, s.organisationId, item.id, s.userId, [
          { change: 'assignee', from: { id: userId, name: FORMER_STAFF }, to: null },
          ...(item.scheduled_start
            ? [
                {
                  change: 'scheduled' as const,
                  from: { start: item.scheduled_start, end: item.scheduled_end },
                  to: null,
                },
              ]
            : []),
        ]);
      }
      await client.query('DELETE FROM memberships WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM role_grants WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM personal_tasks WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM quick_timers WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM desktop_devices WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM desktop_pair_codes WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM user_presence WHERE user_id = $1', [userId]);
      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE (user_id = $1 OR view_as_user_id = $1) AND revoked_at IS NULL',
        [userId],
      );
      await client.query(
        `UPDATE users SET status = 'deleted', deleted_at = now(), display_name = $2,
                email = 'deleted-' || id || '@deleted.invalid', password_hash = NULL,
                totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL,
                failed_sign_ins = 0, locked_until = NULL
         WHERE id = $1`,
        [userId, FORMER_STAFF],
      );
      await clearAllFailures(client, userId);
      await this.log(
        client,
        s,
        'user.deleted',
        { type: 'user', id: userId },
        {
          unassignedTickets: open.rowCount ?? 0,
        },
      );
    });
  }

  /** A person as the people list shows them; a person who does not exist is not found. */
  private async person(client: PoolClient, userId: string): Promise<PersonRow> {
    const { rows } = await client.query<PersonRow>(
      `SELECT u.id, u.email, u.display_name AS "displayName", u.status,
              EXISTS (SELECT 1 FROM role_grants g
                      WHERE g.user_id = u.id AND g.role = 'global_admin') AS "globalAdmin",
              EXISTS (SELECT 1 FROM role_grants g
                      WHERE g.user_id = u.id AND g.role = 'c_level') AS "cLevel",
              COALESCE((SELECT array_agg(m.node_id::text) FROM memberships m
                        WHERE m.user_id = u.id), '{}') AS "memberOf",
              COALESCE((SELECT json_agg(json_build_object('role', g.role, 'nodeId', g.node_id))
                        FROM role_grants g
                        WHERE g.user_id = u.id AND g.node_id IS NOT NULL), '[]') AS roles,
              u.job_title AS "jobTitle"
       FROM users u WHERE u.id = $1`,
      [userId],
    );
    if (!rows[0]) throw new NotFoundException('That person does not exist.');
    return rows[0];
  }

  /**
   * A person's paired desktop computers, for whoever may lock their account.
   * Your own are under Settings, Desktop app.
   */
  computers(s: ActiveSession, access: Access, userId: string): Promise<DesktopDeviceView[]> {
    return this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (!canLockPerson(access, s.userId, person)) throw new ForbiddenException(NO_PERMISSION);
      const { rows } = await client.query<{
        id: string;
        name: string;
        created_at: Date;
        last_seen_at: Date | null;
      }>(
        `SELECT id, name, created_at, last_seen_at FROM desktop_devices
         WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at`,
        [userId],
      );
      const now = Date.now();
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        createdAt: r.created_at.toISOString(),
        lastSeenAt: r.last_seen_at?.toISOString() ?? null,
        online: r.last_seen_at !== null && now - r.last_seen_at.getTime() <= DEVICE_ONLINE_MS,
      }));
    });
  }

  unpairComputer(
    s: ActiveSession,
    access: Access,
    userId: string,
    deviceId: string,
  ): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (!canLockPerson(access, s.userId, person)) throw new ForbiddenException(NO_PERMISSION);
      const { rows } = await client.query<{ name: string }>(
        `UPDATE desktop_devices SET revoked_at = now()
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING name`,
        [deviceId, userId],
      );
      if (!rows[0]) throw new NotFoundException('No such computer.');
      await recordAudit(client, s.organisationId, {
        action: 'desktop.unpaired',
        ...actorOf(s),
        targetType: 'user',
        targetId: userId,
        details: { device: rows[0].name },
      });
    });
  }

  /** Sets or clears a person's job title; the branch rule is `canTitlePerson`. */
  setJobTitle(
    s: ActiveSession,
    access: Access,
    userId: string,
    jobTitle: string | null,
  ): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      const person = await this.person(client, userId);
      if (person.status === 'deleted') throw new NotFoundException('That person does not exist.');
      if (!canTitlePerson(access, person)) throw new ForbiddenException(NO_PERMISSION);
      if ((person.jobTitle ?? null) === jobTitle) return;
      await client.query('UPDATE users SET job_title = $2 WHERE id = $1', [userId, jobTitle]);
      // The title itself isn't logged, only that it changed.
      await this.log(
        client,
        s,
        'user.job_title_changed',
        { type: 'user', id: userId },
        {
          cleared: jobTitle === null,
        },
      );
    });
  }

  /**
   * Turns super admin on or off for someone. The signed-in person must type their own password
   * again, so a stolen session cookie alone can't make
   * another super admin. Five wrong passwords in 15 minutes stop further tries. Someone with no
   * local password (Microsoft sign-in only) relies on their identity provider's own sign-in.
   */
  setGlobalAdmin(
    s: ActiveSession,
    userId: string,
    globalAdmin: boolean,
    password: string,
  ): Promise<void> {
    if (userId === s.userId && !globalAdmin) {
      throw new ForbiddenException('You cannot remove your own super admin role.');
    }
    return this.confirmIdentity(s, userId, password).then(() =>
      this.run(s.organisationId, async (client) => {
        await this.status(client, userId);
        if (globalAdmin) {
          await client.query(
            `INSERT INTO role_grants (organisation_id, user_id, node_id, role)
           VALUES ($1, $2, NULL, 'global_admin') ON CONFLICT DO NOTHING`,
            [s.organisationId, userId],
          );
        } else {
          await client.query(
            "DELETE FROM role_grants WHERE user_id = $1 AND role = 'global_admin'",
            [userId],
          );
        }
        await this.log(client, s, globalAdmin ? 'global_admin.granted' : 'global_admin.revoked', {
          type: 'user',
          id: userId,
        });
      }),
    );
  }

  /**
   * Checks the signed-in person's own password in its own transaction, so a failure is kept.
   * Someone with no local password (Microsoft sign-in only) must instead have just signed in
   * with Microsoft again: that fresh sign-in is good for
   * five minutes and for one use.
   */
  async confirmIdentity(s: ActiveSession, userId: string, password: string): Promise<void> {
    const result = await this.run(s.organisationId, async (client) => {
      const { rows: me } = await client.query<{
        password_hash: string | null;
        auth_method: string;
      }>(
        `SELECT u.password_hash, se.auth_method FROM users u, sessions se
         WHERE u.id = $1 AND se.id = $2 FOR UPDATE OF u`,
        [s.realUserId, s.sessionId],
      );
      // Confirm the way this session signed in: a Microsoft session
      // needs a fresh Microsoft sign-in even if the account also has a local password.
      if (!me[0]?.password_hash || me[0].auth_method === 'microsoft') {
        const { rows } = await client.query(
          `UPDATE sessions SET reauth_at = NULL
           WHERE id = $1 AND reauth_at > now() - interval '5 minutes' RETURNING 1`,
          [s.sessionId],
        );
        return rows.length ? ('ok' as const) : ('reauth' as const);
      }
      const { rows: failed } = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM audit_events
         WHERE action = 'global_admin.confirm_failed' AND actor_user_id = $1
           AND occurred_at > now() - interval '15 minutes'`,
        [s.realUserId],
      );
      if (Number(failed[0]?.n ?? 0) >= 5) return 'limit' as const;
      if (await verifyPassword(me[0].password_hash, password)) return 'ok' as const;
      await this.log(client, s, 'global_admin.confirm_failed', { type: 'user', id: userId });
      return 'wrong' as const;
    });
    if (result === 'limit') {
      throw new ForbiddenException('Too many wrong passwords. Try again in 15 minutes.');
    }
    if (result === 'wrong') throw new ForbiddenException('That is not your password.');
    if (result === 'reauth') {
      throw new ForbiddenException('Confirm with Microsoft first, then try again.');
    }
  }

  /** How the signed-in person confirms risky steps: their password, or a fresh Microsoft sign-in. */
  confirmMethod(s: ActiveSession): Promise<{ method: 'password' | 'microsoft'; fresh: boolean }> {
    return this.run(s.organisationId, async (client) => {
      const { rows } = await client.query<{ has_password: boolean; fresh: boolean }>(
        `SELECT (u.password_hash IS NOT NULL AND se.auth_method <> 'microsoft') AS has_password,
                COALESCE(se.reauth_at > now() - interval '5 minutes', false) AS fresh
         FROM users u, sessions se WHERE u.id = $1 AND se.id = $2`,
        [s.realUserId, s.sessionId],
      );
      const row = rows[0];
      return { method: row?.has_password ? 'password' : 'microsoft', fresh: row?.fresh ?? false };
    });
  }

  /**
   * Taking over a super admin's sign-in (new email, a password reset link, a reset
   * authenticator) is as good as becoming one, so it asks for the same confirmation as making
   * someone a super admin.
   */
  private async confirmIfSuperAdmin(
    s: ActiveSession,
    userId: string,
    password: string,
  ): Promise<void> {
    const isAdmin = await this.run(s.organisationId, async (client) => {
      const { rowCount } = await client.query(
        "SELECT 1 FROM role_grants WHERE user_id = $1 AND role = 'global_admin'",
        [userId],
      );
      return (rowCount ?? 0) > 0;
    });
    if (isAdmin) await this.confirmIdentity(s, userId, password);
  }

  addNode(
    s: ActiveSession,
    parentId: string | null,
    kind: NodeKind,
    name: string,
  ): Promise<TreeNodeView> {
    return this.run(s.organisationId, async (client) => {
      await this.checkShape(client, kind, parentId);
      const { rows } = await client.query<TreeNodeView>(
        `INSERT INTO tree_nodes (organisation_id, parent_id, kind, name) VALUES ($1, $2, $3, $4)
         RETURNING id, parent_id AS "parentId", kind, name`,
        [s.organisationId, parentId, kind, name],
      );
      const node = rows[0]!;
      await this.log(client, s, 'node.created', { type: 'node', id: node.id }, { name, kind });
      return node;
    });
  }

  /** Keeps the fixed shape: C-level, then divisions, departments and teams (see childKinds). */
  private async checkShape(
    client: PoolClient,
    kind: NodeKind,
    parentId: string | null,
  ): Promise<void> {
    let parentKind: NodeKind | null = null;
    if (parentId !== null) {
      const { rows } = await client.query<{ kind: NodeKind }>(
        'SELECT kind FROM tree_nodes WHERE id = $1',
        [parentId],
      );
      if (!rows[0]) throw new NotFoundException('That part of the tree does not exist.');
      parentKind = rows[0].kind;
    }
    if (!childKinds(parentKind).includes(kind)) {
      const where = parentKind ?? 'top';
      throw new BadRequestException(
        where === 'top'
          ? 'Only a division can sit at the top, under C-level.'
          : `A ${kind} can’t go directly under a ${where}. The order is division, department, team.`,
      );
    }
  }

  renameNode(s: ActiveSession, access: Access, nodeId: string, name: string): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      await this.checkCanManageFromAbove(client, access, nodeId);
      const from = await this.nodeName(client, nodeId);
      await client.query('UPDATE tree_nodes SET name = $1 WHERE id = $2', [name, nodeId]);
      await this.log(client, s, 'node.renamed', { type: 'node', id: nodeId }, { from, to: name });
    });
  }

  /**
   * Moves a division, department or team, with everything in it, under another node or to
   * the top. Super admins only.
   */
  moveNode(s: ActiveSession, nodeId: string, parentId: string | null): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      const { rows } = await client.query<{
        name: string;
        parentId: string | null;
        kind: NodeKind;
      }>('SELECT name, parent_id AS "parentId", kind FROM tree_nodes WHERE id = $1 FOR UPDATE', [
        nodeId,
      ]);
      const node = rows[0];
      if (!node) throw new NotFoundException('That part of the tree does not exist.');
      const nodeKind = node.kind;
      if (node.parentId === parentId) return;
      if (parentId !== null) {
        // The new parent must exist and must not be the node itself or anything below it.
        const { rows: above } = await client.query<{ id: string }>(
          `WITH RECURSIVE up AS (
             SELECT id, parent_id, ARRAY[id] AS path FROM tree_nodes WHERE id = $1
             UNION ALL
             SELECT n.id, n.parent_id, up.path || n.id
               FROM tree_nodes n JOIN up ON n.id = up.parent_id
              WHERE NOT n.id = ANY(up.path)
           )
           SELECT id FROM up`,
          [parentId],
        );
        if (above.length === 0)
          throw new NotFoundException('That part of the tree does not exist.');
        if (above.some((n) => n.id === nodeId)) {
          throw new ConflictException('Something can’t be moved inside itself.');
        }
      }
      await this.checkShape(client, nodeKind, parentId);
      await client.query('UPDATE tree_nodes SET parent_id = $1 WHERE id = $2', [parentId, nodeId]);
      await this.log(
        client,
        s,
        'node.moved',
        { type: 'node', id: nodeId },
        {
          name: node.name,
          from: node.parentId ? await this.nodeName(client, node.parentId) : null,
          to: parentId ? await this.nodeName(client, parentId) : null,
        },
      );
    });
  }

  removeNode(s: ActiveSession, access: Access, nodeId: string): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      await this.checkCanManageFromAbove(client, access, nodeId);
      const { rows } = await client.query<{ children: number; members: number; grants: number }>(
        `SELECT (SELECT count(*)::int FROM tree_nodes WHERE parent_id = $1) AS children,
                (SELECT count(*)::int FROM memberships WHERE node_id = $1) AS members,
                (SELECT count(*)::int FROM role_grants WHERE node_id = $1) AS grants`,
        [nodeId],
      );
      const { children, members, grants } = rows[0]!;
      if (children || members || grants) {
        throw new ConflictException(
          'Only an empty department or team can be removed. Move or remove the teams, people, leads and coordinators in it first.',
        );
      }
      const name = await this.nodeName(client, nodeId);
      // A department named on a customer's agreement is just cleared there.
      await client.query(
        'UPDATE company_agreements SET department_node_id = NULL WHERE department_node_id = $1',
        [nodeId],
      );
      // Team-to-team access that names this group goes with it, and is recorded like any change.
      const teamAccess = await client.query<{
        id: string;
        name: string;
        target: string;
        open: boolean;
        edit: boolean;
      }>(
        `SELECT g.id, g.name, t.name AS target, a.can_open AS open, a.can_edit AS edit
         FROM node_ticket_access a
         JOIN tree_nodes g ON g.id = a.node_id JOIN tree_nodes t ON t.id = a.target_node_id
         WHERE $1 IN (a.node_id, a.target_node_id) ORDER BY g.name, t.name`,
        [nodeId],
      );
      for (const a of teamAccess.rows) {
        await this.log(
          client,
          s,
          'visibility.team_access_changed',
          { type: 'node', id: a.id },
          {
            name: a.name,
            targetGroup: a.target,
            from: ['see', a.open && 'open', a.edit && 'change'].filter(Boolean).join(', '),
            to: 'nothing extra',
          },
        );
      }
      await client.query('DELETE FROM tree_nodes WHERE id = $1', [nodeId]);
      await this.log(client, s, 'node.removed', { type: 'node', id: nodeId }, { name });
    });
  }

  addMember(s: ActiveSession, nodeId: string, userId: string): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      await this.status(client, userId);
      await this.checkUnassigned(client, userId, { nodeId, role: null });
      await client.query(
        `INSERT INTO memberships (organisation_id, user_id, node_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [s.organisationId, userId, nodeId],
      );
      await this.log(
        client,
        s,
        'membership.added',
        { type: 'user', id: userId },
        {
          nodeId,
          nodeName: await this.nodeName(client, nodeId),
        },
      );
    });
  }

  removeMember(s: ActiveSession, nodeId: string, userId: string): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      const { rowCount } = await client.query(
        'DELETE FROM memberships WHERE node_id = $1 AND user_id = $2',
        [nodeId, userId],
      );
      if (rowCount) {
        await this.log(
          client,
          s,
          'membership.removed',
          { type: 'user', id: userId },
          {
            nodeId,
            nodeName: await this.nodeName(client, nodeId),
          },
        );
      }
    });
  }

  grantRole(
    s: ActiveSession,
    access: Access,
    nodeId: string,
    userId: string,
    role: NodeRole,
  ): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      await this.checkCanManageFromAbove(client, access, nodeId);
      // The executive role carries rights (finance among them) that a manager may not hold.
      if (role === 'executive' && !access.cLevel && !access.globalAdmin) {
        throw new ForbiddenException('Only C-level or a super admin can give the executive role.');
      }
      await this.status(client, userId);
      await this.checkUnassigned(client, userId, { nodeId, role });
      if (role === 'team_lead') {
        const { rows: lead } = await client.query(
          `SELECT 1 FROM role_grants WHERE node_id = $1 AND role = 'team_lead' AND user_id <> $2 LIMIT 1`,
          [nodeId, userId],
        );
        if (lead[0]) {
          throw new ConflictException('This team already has a team lead. Remove them first.');
        }
      }
      await client.query(
        `INSERT INTO role_grants (organisation_id, user_id, node_id, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [s.organisationId, userId, nodeId, role],
      );
      await this.log(
        client,
        s,
        'role.granted',
        { type: 'user', id: userId },
        {
          role,
          nodeId,
          nodeName: await this.nodeName(client, nodeId),
        },
      );
    });
  }

  revokeRole(
    s: ActiveSession,
    access: Access,
    nodeId: string,
    userId: string,
    role: NodeRole,
  ): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      await this.checkCanManageFromAbove(client, access, nodeId);
      const { rowCount } = await client.query(
        'DELETE FROM role_grants WHERE node_id = $1 AND user_id = $2 AND role = $3',
        [nodeId, userId, role],
      );
      if (rowCount) {
        await this.log(
          client,
          s,
          'role.revoked',
          { type: 'user', id: userId },
          {
            role,
            nodeId,
            nodeName: await this.nodeName(client, nodeId),
          },
        );
      }
    });
  }

  /** A person's status; a person who does not exist is a bad request. */
  private async status(client: PoolClient, userId: string): Promise<UserStatus> {
    const { rows } = await client.query<{ status: UserStatus }>(
      'SELECT status FROM users WHERE id = $1',
      [userId],
    );
    if (!rows[0] || rows[0].status === 'deleted') {
      throw new NotFoundException('That person does not exist.');
    }
    return rows[0].status;
  }

  /** Puts someone in the C-level group, or takes them out. Super admins and C-level only. */
  setCLevel(s: ActiveSession, userId: string, cLevel: boolean): Promise<void> {
    return this.run(s.organisationId, async (client) => {
      await this.status(client, userId);
      if (cLevel) {
        await this.checkUnassigned(client, userId, { nodeId: null, role: 'c_level' });
        const { rowCount } = await client.query(
          `INSERT INTO role_grants (organisation_id, user_id, node_id, role)
           VALUES ($1, $2, NULL, 'c_level') ON CONFLICT DO NOTHING`,
          [s.organisationId, userId],
        );
        if (rowCount) {
          await this.log(
            client,
            s,
            'role.granted',
            { type: 'user', id: userId },
            { role: 'c_level' },
          );
        }
      } else {
        const { rowCount } = await client.query(
          "DELETE FROM role_grants WHERE user_id = $1 AND role = 'c_level'",
          [userId],
        );
        if (rowCount) {
          await this.log(
            client,
            s,
            'role.revoked',
            { type: 'user', id: userId },
            { role: 'c_level' },
          );
        }
      }
    });
  }

  /**
   * A person holds one assignment at a time, at any level: C-level, executive, manager,
   * coordinator, team lead or member. Being a super admin
   * doesn't count. Refuses if they already hold anything other than `keep`.
   */
  private async checkUnassigned(
    client: PoolClient,
    userId: string,
    keep: { nodeId: string | null; role: string | null },
  ): Promise<void> {
    const { rows } = await client.query<{
      role: string | null;
      nodeId: string | null;
      name: string | null;
    }>(
      `SELECT NULL::text AS role, m.node_id AS "nodeId", n.name
         FROM memberships m JOIN tree_nodes n ON n.id = m.node_id WHERE m.user_id = $1
       UNION ALL
       SELECT g.role::text, g.node_id, n.name
         FROM role_grants g LEFT JOIN tree_nodes n ON n.id = g.node_id
        WHERE g.user_id = $1 AND g.role <> 'global_admin'`,
      [userId],
    );
    const other = rows.find((r) => r.role !== keep.role || r.nodeId !== keep.nodeId);
    if (!other) return;
    const where =
      other.role === null
        ? `in ${other.name}`
        : other.role === 'c_level'
          ? 'in C-level'
          : `${ASSIGNMENT_LABELS[other.role] ?? other.role} of ${other.name}`;
    throw new ConflictException(
      `This person is already ${where}. Someone holds one place at a time: remove them there first, or move them from People, Manage.`,
    );
  }

  private async checkCanManageFromAbove(
    client: PoolClient,
    access: Access,
    nodeId: string,
  ): Promise<void> {
    const { rows } = await client.query<{ parentId: string | null }>(
      'SELECT parent_id AS "parentId" FROM tree_nodes WHERE id = $1',
      [nodeId],
    );
    if (!rows[0]) throw new ForbiddenException(NO_PERMISSION);
    const parentId = rows[0].parentId ?? undefined;
    if (!access.can('tree.manage', parentId)) throw new ForbiddenException(NO_PERMISSION);
  }
}
