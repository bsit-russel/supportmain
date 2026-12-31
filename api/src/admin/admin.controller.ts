import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { PersonView, TreeNodeView } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { AdminService } from './admin.service';

const uuid = z.string().uuid();
const name = z.string().trim().min(1).max(100);

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

/** The own password sent with a risky step; empty when none was sent. */
const confirmation = (body: unknown): string =>
  parse(z.object({ password: z.string().max(256).default('') }), body ?? {}, 'Type your password.')
    .password;
const userIdParam = (value: string) => parse(uuid, value, 'That person does not exist.');
const role = z.enum(['executive', 'lead', 'team_lead', 'coordinator']);

/**
 * The admin screens' API. Every endpoint needs a signed-in, MFA-complete session and the
 * permission named on it; see api/src/access/permissions.ts.
 */
@Controller('admin')
@UseGuards(SignedInGuard, PermissionGuard)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  /** Everyone, for super admins and for leads choosing people to add to their teams. */
  @Get('people')
  @RequirePermission('people.manage', 'anywhere')
  people(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Query('screen') screen?: string,
  ): Promise<PersonView[]> {
    // Which screen asked, so the audit log can say what was being looked at.
    return this.admin.people(s, access, screen === 'teams' ? 'teams.viewed' : 'people.viewed');
  }

  /** Names, titles and places for the read-only organogram: everyone who works tickets. */
  @Get('organogram-people')
  @RequirePermission('tickets.work', 'anywhere')
  organogramPeople(@CurrentSession() s: ActiveSession): Promise<PersonView[]> {
    return this.admin.organogramPeople(s);
  }

  /** Creates an account and emails an invitation. Super admins only. */
  @Post('people')
  @RequirePermission('organisation.configure')
  invite(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<{ id: string }> {
    const { email, displayName } = parse(
      z.object({ email: z.string().trim().toLowerCase().email().max(320), displayName: name }),
      body,
      'Enter a name and a valid email address.',
    );
    return this.admin.invite(s, email, displayName);
  }

  @Post('people/:userId/invite')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  resendInvite(@CurrentSession() s: ActiveSession, @Param('userId') userId: string) {
    return this.admin.resendInvite(s, userIdParam(userId));
  }

  /**
   * Locks, disables or brings back an account. Super admins, and managers for people who work
   * only inside their branch (checked in the service).
   */
  @Post('people/:userId/status')
  @HttpCode(204)
  @RequirePermission('people.manage', 'anywhere')
  setStatus(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    const { status } = parse(
      z.object({ status: z.enum(['active', 'locked', 'disabled']) }),
      body,
      'Choose active, locked or disabled.',
    );
    return this.admin.setStatus(s, access, userIdParam(userId), status);
  }

  /** Sets or clears a job title (for example CEO). Their own branch and below only, checked in the service. */
  @Put('people/:userId/job-title')
  @HttpCode(204)
  @RequirePermission('people.manage', 'anywhere')
  setJobTitle(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    const { jobTitle } = parse(
      z.object({ jobTitle: z.string().trim().max(60).nullable() }).strict(),
      body,
      'Keep the title to 60 characters.',
    );
    return this.admin.setJobTitle(s, access, userIdParam(userId), jobTitle || null);
  }

  /** Whether risky steps are confirmed with the person's password or a fresh Microsoft sign-in. */
  @Get('confirm-method')
  @RequirePermission('people.manage')
  confirmMethod(@CurrentSession() s: ActiveSession) {
    return this.admin.confirmMethod(s);
  }

  /** Changes a person's name or email address. Super admins only. */
  @Patch('people/:userId')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  updatePerson(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    const changes = parse(
      z
        .object({
          displayName: name.optional(),
          email: z.string().trim().toLowerCase().email().max(320).optional(),
          password: z.string().max(256).optional(),
        })
        .strict(),
      body,
      'Enter a name and a valid email address.',
    );
    const { password, ...fields } = changes;
    return this.admin.updatePerson(s, userIdParam(userId), fields, password);
  }

  /** Emails the person a password reset link. Super admins only. */
  @Post('people/:userId/password-reset')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  sendPasswordReset(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    return this.admin.sendPasswordReset(s, userIdParam(userId), confirmation(body));
  }

  /** Turns off the person's authenticator so they set it up again. Super admins only. */
  @Post('people/:userId/reset-mfa')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  resetMfa(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    return this.admin.resetPersonMfa(s, userIdParam(userId), confirmation(body));
  }

  /** A person's paired desktop computers: the same people who may lock their account. */
  @Get('people/:userId/computers')
  @RequirePermission('people.manage', 'anywhere')
  computers(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('userId') userId: string,
  ) {
    return this.admin.computers(s, access, userIdParam(userId));
  }

  @Delete('people/:userId/computers/:deviceId')
  @HttpCode(204)
  @RequirePermission('people.manage', 'anywhere')
  unpairComputer(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('userId') userId: string,
    @Param('deviceId') deviceId: string,
  ) {
    return this.admin.unpairComputer(s, access, userIdParam(userId), userIdParam(deviceId));
  }

  /** Deletes an account for good, keeping their past work as "Former staff member". */
  @Delete('people/:userId')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  deletePerson(@CurrentSession() s: ActiveSession, @Param('userId') userId: string) {
    return this.admin.deletePerson(s, userIdParam(userId));
  }

  @Post('people/:userId/global-admin')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  setGlobalAdmin(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    const { globalAdmin, password } = parse(
      z.object({ globalAdmin: z.boolean(), password: z.string().max(256).default('') }),
      body,
      'Say yes or no, and type your password.',
    );
    return this.admin.setGlobalAdmin(s, userIdParam(userId), globalAdmin, password);
  }

  /** Puts someone in the C-level group, or takes them out. Super admins and C-level only. */
  @Post('people/:userId/c-level')
  @HttpCode(204)
  @RequirePermission('tree.manage')
  setCLevel(
    @CurrentSession() s: ActiveSession,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ) {
    const { cLevel } = parse(z.object({ cLevel: z.boolean() }), body, 'Say yes or no.');
    return this.admin.setCLevel(s, userIdParam(userId), cLevel);
  }

  /** Adds a department or team. A top-level one needs a super admin. */
  @Post('tree')
  @RequirePermission('tree.manage', 'body.parentId')
  addNode(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<TreeNodeView> {
    const input = parse(
      z.object({
        parentId: uuid.nullish(),
        kind: z.enum(['division', 'department', 'team']),
        name,
      }),
      body,
      'Enter a name, and choose division, department or team.',
    );
    return this.admin.addNode(s, input.parentId ?? null, input.kind, input.name);
  }

  @Patch('tree/:nodeId')
  @HttpCode(204)
  @RequirePermission('tree.manage', 'nodeId')
  renameNode(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('nodeId') nodeId: string,
    @Body() body: unknown,
  ) {
    const input = parse(z.object({ name }), body, 'Enter a name.');
    return this.admin.renameNode(s, access, nodeId, input.name);
  }

  /** Moves a node, with everything in it, under another node or to the top. Super admins. */
  @Patch('tree/:nodeId/parent')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  moveNode(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId') nodeId: string,
    @Body() body: unknown,
  ) {
    const input = parse(z.object({ parentId: uuid.nullable() }), body, 'Choose where to move it.');
    return this.admin.moveNode(s, parse(uuid, nodeId, 'Choose where to move it.'), input.parentId);
  }

  @Delete('tree/:nodeId')
  @HttpCode(204)
  @RequirePermission('tree.manage', 'nodeId')
  removeNode(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('nodeId') nodeId: string,
  ) {
    return this.admin.removeNode(s, access, nodeId);
  }

  @Post('tree/:nodeId/members')
  @HttpCode(204)
  @RequirePermission('people.manage', 'nodeId')
  addMember(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId') nodeId: string,
    @Body() body: unknown,
  ) {
    const { userId } = parse(z.object({ userId: uuid }), body, 'Choose a person.');
    return this.admin.addMember(s, nodeId, userId);
  }

  @Delete('tree/:nodeId/members/:userId')
  @HttpCode(204)
  @RequirePermission('people.manage', 'nodeId')
  removeMember(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId') nodeId: string,
    @Param('userId') userId: string,
  ) {
    return this.admin.removeMember(s, nodeId, userIdParam(userId));
  }

  /** Makes someone a lead or coordinator of a node. Needs rights over the node above. */
  @Post('tree/:nodeId/roles')
  @HttpCode(204)
  @RequirePermission('tree.manage', 'nodeId')
  grantRole(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('nodeId') nodeId: string,
    @Body() body: unknown,
  ) {
    const input = parse(z.object({ userId: uuid, role }), body, 'Choose a person and a role.');
    return this.admin.grantRole(s, access, nodeId, input.userId, input.role);
  }

  @Delete('tree/:nodeId/roles/:role/:userId')
  @HttpCode(204)
  @RequirePermission('tree.manage', 'nodeId')
  revokeRole(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('nodeId') nodeId: string,
    @Param('role') roleName: string,
    @Param('userId') userId: string,
  ) {
    const parsedRole = parse(
      role,
      roleName,
      'Choose executive, manager, team lead or coordinator.',
    );
    return this.admin.revokeRole(s, access, nodeId, userIdParam(userId), parsedRole);
  }
}
