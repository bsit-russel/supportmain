import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { recordAudit } from '../audit/audit';
import { AuthService } from '../auth/auth.service';
import { readCookie } from '../auth/cookies';
import type { Pool } from 'pg';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import { SESSION_COOKIE, type ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { RequirePermission, PermissionGuard } from './access.guard';
import { AccessService } from './access.service';
import type { AccessSummary } from './permissions';

interface TreeNodeView {
  id: string;
  parentId: string | null;
  kind: 'department' | 'team';
  name: string;
}

interface MemberView {
  id: string;
  displayName: string;
  email: string;
}

@Controller()
export class AccessController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly accessService: AccessService,
    private readonly auth: AuthService,
  ) {}

  /**
   * Starts viewing the app as someone else, to see what they see. Super admins only. The
   * session stays read-only until viewing stops: SignedInGuard refuses every change.
   */
  @Post('view-as')
  @HttpCode(204)
  @UseGuards(SignedInGuard)
  async startViewingAs(
    @CurrentSession() session: ActiveSession,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = z.object({ userId: z.string().uuid() }).safeParse(body);
    if (!parsed.success) throw new BadRequestException('Choose a person.');
    const { userId } = parsed.data;
    const access = await this.accessService.forUser(session.organisationId, session.realUserId);
    if (!access.globalAdmin) {
      throw new ForbiddenException('Only a super admin can view as someone else.');
    }
    if (userId === session.realUserId) throw new BadRequestException('That is you.');
    await withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rowCount } = await client.query(
        "SELECT 1 FROM users WHERE id = $1 AND status = 'active'",
        [userId],
      );
      if (!rowCount) throw new NotFoundException('You can only view as an active account.');
      await client.query('UPDATE sessions SET view_as_user_id = $1 WHERE id = $2', [
        userId,
        session.sessionId,
      ]);
      await recordAudit(client, session.organisationId, {
        action: 'view_as.started',
        actorUserId: session.realUserId,
        targetType: 'user',
        targetId: userId,
      });
    });
  }

  /** Stops viewing as someone else. Allowed while read-only, unlike every other change. */
  @Post('view-as/stop')
  @HttpCode(204)
  async stopViewingAs(@Req() req: Request): Promise<void> {
    const session = await this.auth.session(readCookie(req, SESSION_COOKIE));
    if (!session) throw new UnauthorizedException('You are not signed in.');
    if (!session.viewingAs) return;
    await withOrganisation(this.pool, session.organisationId, async (client) => {
      await client.query('UPDATE sessions SET view_as_user_id = NULL WHERE id = $1', [
        session.sessionId,
      ]);
      await recordAudit(client, session.organisationId, {
        action: 'view_as.stopped',
        actorUserId: session.realUserId,
        targetType: 'user',
        targetId: session.userId,
      });
    });
  }

  /** What the signed-in person may do, so the web app can show only what they can use. */
  @Get('access/me')
  @UseGuards(SignedInGuard)
  async myAccess(@CurrentSession() session: ActiveSession): Promise<AccessSummary> {
    return (await this.accessService.forUser(session.organisationId, session.userId)).summary();
  }

  /** The management tree: departments and teams, without the people in them. */
  @Get('tree')
  @UseGuards(SignedInGuard)
  tree(@CurrentSession() session: ActiveSession): Promise<TreeNodeView[]> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rows } = await client.query<TreeNodeView>(
        'SELECT id, parent_id AS "parentId", kind, name FROM tree_nodes ORDER BY name',
      );
      return rows;
    });
  }

  /** The people in a node. Only for those who manage people there. */
  @Get('tree/:nodeId/members')
  @UseGuards(SignedInGuard, PermissionGuard)
  @RequirePermission('people.manage', 'nodeId')
  members(
    @CurrentSession() session: ActiveSession,
    @Param('nodeId') nodeId: string,
  ): Promise<MemberView[]> {
    return withOrganisation(this.pool, session.organisationId, async (client) => {
      const { rows } = await client.query<MemberView>(
        `SELECT u.id, u.display_name AS "displayName", u.email
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.node_id = $1
          ORDER BY u.display_name`,
        [nodeId],
      );
      return rows;
    });
  }
}
