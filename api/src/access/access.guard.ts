import {
  createParamDecorator,
  ForbiddenException,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { ActiveSession } from '../auth/sessions';
import { AccessService } from './access.service';
import type { Access, Permission } from './permissions';

type RequestWithAccess = Request & { session?: ActiveSession; access?: Access };

/**
 * Where the node to check comes from:
 * - absent: the permission is checked for the whole organisation (super admins only);
 * - 'name': the route parameter of that name (a missing parameter is refused);
 * - 'body.name': that field of the JSON body (missing or null means the whole organisation,
 *   for example adding a top-level department);
 * - 'anywhere': the person holds the permission on at least one node, or is a super admin.
 */
type NodeSource = string;

interface Requirement {
  permission: Permission;
  node?: NodeSource;
}

const REQUIREMENT = 'supportmain:permission';

/**
 * Says which permission an endpoint needs. With a route parameter name, the permission is
 * checked on the node in that parameter, for example:
 *
 *   @UseGuards(SignedInGuard, PermissionGuard)
 *   @RequirePermission('people.manage', 'nodeId')
 *   @Get('tree/:nodeId/members')
 */
export const RequirePermission = (permission: Permission, node?: NodeSource) =>
  SetMetadata(REQUIREMENT, { permission, node } satisfies Requirement);

function allowed(req: RequestWithAccess, access: Access, requirement: Requirement): boolean {
  const { permission, node } = requirement;
  if (node === undefined) return access.can(permission);
  if (node === 'anywhere')
    return access.can(permission) || access.nodesWhere(permission).length > 0;
  if (node.startsWith('body.')) {
    const value = (req.body as Record<string, unknown> | undefined)?.[node.slice(5)];
    if (value === undefined || value === null) return access.can(permission);
    return typeof value === 'string' && access.can(permission, value);
  }
  const value = req.params[node];
  return typeof value === 'string' && access.can(permission, value);
}

/**
 * Refuses the request unless the signed-in person holds the permission named by
 * @RequirePermission. Always list it after SignedInGuard. An endpoint with the guard but no
 * @RequirePermission is refused, so a forgotten decorator fails closed.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly accessService: AccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithAccess>();
    const session = req.session;
    if (!session) throw new Error('PermissionGuard used without SignedInGuard before it');
    const requirement = this.reflector.getAllAndOverride<Requirement | undefined>(REQUIREMENT, [
      context.getHandler(),
      context.getClass(),
    ]);
    const access = await this.accessService.forUser(session.organisationId, session.userId);
    req.access = access;
    if (!requirement || !allowed(req, access, requirement)) {
      throw new ForbiddenException('You do not have permission to do that.');
    }
    return true;
  }
}

/** The access PermissionGuard loaded, as a handler parameter: @CurrentAccess() access. */
export const CurrentAccess = createParamDecorator((_: unknown, context: ExecutionContext) => {
  const access = context.switchToHttp().getRequest<RequestWithAccess>().access;
  if (!access) throw new Error('CurrentAccess used without PermissionGuard');
  return access;
});
