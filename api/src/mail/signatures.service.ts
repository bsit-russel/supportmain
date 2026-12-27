import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { SignatureView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { sanitiseSignature, signatureHtml } from './html';
import { effectiveSignature, inheritedForNode } from './signatures';
import { loadMailSettings } from './outbox';

const NO_PERMISSION = 'You do not have permission to do that.';

/**
 * Signatures per organisation, group and person. Only managers and
 * up edit them: an agent never edits their own, so signatures stay consistent. A group's
 * signature needs people.manage on that group; a person's needs it on every place they sit;
 * the organisation's is for super admins.
 */
@Injectable()
export class SignaturesService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  private clean(html: string | null): string | null {
    if (!html || !html.trim()) return null;
    try {
      return sanitiseSignature(html) || null;
    } catch (error) {
      if (error instanceof RangeError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private async log(
    client: PoolClient,
    s: ActiveSession,
    target: { type: 'organisation' | 'node' | 'user'; id: string },
    cleared: boolean,
  ): Promise<void> {
    // The signature itself is not logged, only where it changed.
    await recordAudit(client, s.organisationId, {
      action: 'mail.signature_changed',
      ...actorOf(s),
      targetType: target.type,
      targetId: target.id,
      details: { cleared },
    });
  }

  async getOrganisation(s: ActiveSession): Promise<SignatureView> {
    return this.run(s, async (client) => {
      const own = signatureHtml((await loadMailSettings(client))?.signature ?? null) || null;
      const effective = own
        ? ({ html: own, source: { kind: 'organisation', name: null } } as const)
        : ({ html: '', source: { kind: 'none', name: null } } as const);
      return { own, effective, inherited: { html: '', source: { kind: 'none', name: null } } };
    });
  }

  async setOrganisation(s: ActiveSession, html: string | null): Promise<SignatureView> {
    const signature = this.clean(html);
    await this.run(s, async (client) => {
      // The mailbox settings row may not exist yet (mail not set up): create it switched off.
      await client.query(
        `INSERT INTO mail_settings (organisation_id, signature) VALUES ($1, $2)
         ON CONFLICT (organisation_id) DO UPDATE SET signature = EXCLUDED.signature, updated_at = now()`,
        [s.organisationId, signature],
      );
      await this.log(client, s, { type: 'organisation', id: s.organisationId }, !signature);
    });
    return this.getOrganisation(s);
  }

  async getNode(s: ActiveSession, nodeId: string): Promise<SignatureView> {
    return this.run(s, async (client) => {
      const node = await client.query<{ signature: string | null; name: string }>(
        'SELECT signature, name FROM tree_nodes WHERE id = $1',
        [nodeId],
      );
      if (!node.rows[0]) throw new NotFoundException('That group is not there.');
      const org = (await loadMailSettings(client))?.signature ?? null;
      const own = signatureHtml(node.rows[0].signature) || null;
      const inherited = (await inheritedForNode(client, nodeId, org)) as SignatureView['inherited'];
      const effective: SignatureView['effective'] = own
        ? { html: own, source: { kind: 'group', name: node.rows[0].name } }
        : inherited;
      return { own, effective, inherited };
    });
  }

  async setNode(s: ActiveSession, nodeId: string, html: string | null): Promise<SignatureView> {
    const signature = this.clean(html);
    await this.run(s, async (client) => {
      const done = await client.query('UPDATE tree_nodes SET signature = $2 WHERE id = $1', [
        nodeId,
        signature,
      ]);
      if (!done.rowCount) throw new NotFoundException('That group is not there.');
      await this.log(client, s, { type: 'node', id: nodeId }, !signature);
    });
    return this.getNode(s, nodeId);
  }

  /** Whether the person's places are all ones the viewer manages (the same rule as locking). */
  private async mayManagePerson(
    client: PoolClient,
    access: Access,
    userId: string,
  ): Promise<boolean> {
    if (access.globalAdmin || access.cLevel) return true;
    const person = await client.query<{ global_admin: boolean; c_level: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM role_grants WHERE user_id = $1 AND role::text = 'global_admin') AS global_admin,
              EXISTS (SELECT 1 FROM role_grants WHERE user_id = $1 AND role::text = 'c_level') AS c_level`,
      [userId],
    );
    if (person.rows[0]?.global_admin || person.rows[0]?.c_level) return false;
    const places = await client.query<{ node_id: string }>(
      `SELECT node_id FROM memberships WHERE user_id = $1
       UNION SELECT node_id FROM role_grants
             WHERE user_id = $1 AND node_id IS NOT NULL AND role::text <> 'coordinator'`,
      [userId],
    );
    return (
      places.rows.length > 0 && places.rows.every((p) => access.can('people.manage', p.node_id))
    );
  }

  async getUser(s: ActiveSession, access: Access, userId: string): Promise<SignatureView> {
    return this.run(s, async (client) => {
      const exists = await client.query<{ signature: string | null }>(
        "SELECT signature FROM users WHERE id = $1 AND status <> 'deleted'",
        [userId],
      );
      if (!exists.rows[0]) throw new NotFoundException('That person is not there.');
      if (!(await this.mayManagePerson(client, access, userId))) {
        throw new ForbiddenException(NO_PERMISSION);
      }
      const org = (await loadMailSettings(client))?.signature ?? null;
      const own = signatureHtml(exists.rows[0].signature) || null;
      const effective = await effectiveSignature(client, userId, org);
      const withoutOwn = await effectiveSignature(client, userId, org, true);
      return {
        own,
        effective,
        inherited: {
          html: withoutOwn.html,
          source: withoutOwn.source as SignatureView['inherited']['source'],
        },
      };
    });
  }

  async setUser(
    s: ActiveSession,
    access: Access,
    userId: string,
    html: string | null,
  ): Promise<SignatureView> {
    const signature = this.clean(html);
    await this.run(s, async (client) => {
      const exists = await client.query(
        "SELECT 1 FROM users WHERE id = $1 AND status <> 'deleted'",
        [userId],
      );
      if (!exists.rowCount) throw new NotFoundException('That person is not there.');
      if (!(await this.mayManagePerson(client, access, userId))) {
        throw new ForbiddenException(NO_PERMISSION);
      }
      await client.query('UPDATE users SET signature = $2 WHERE id = $1', [userId, signature]);
      await this.log(client, s, { type: 'user', id: userId }, !signature);
    });
    return this.getUser(s, access, userId);
  }
}
