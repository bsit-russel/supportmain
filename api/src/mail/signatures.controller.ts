import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { SignatureView } from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { SignaturesService } from './signatures.service';

const body = z.object({ signature: z.string().max(200_000).nullable() });

function parse(value: unknown): string | null {
  const parsed = body.safeParse(value);
  if (!parsed.success) throw new BadRequestException('Send the signature as text.');
  return parsed.data.signature;
}

/**
 * Signatures for the organisation, a group or a person. Managers and
 * up only; the service adds the per-person rule.
 */
@Controller('signatures')
@UseGuards(SignedInGuard, PermissionGuard)
export class SignaturesController {
  constructor(private readonly signatures: SignaturesService) {}

  @Get('organisation')
  @RequirePermission('organisation.configure')
  organisation(@CurrentSession() s: ActiveSession): Promise<SignatureView> {
    return this.signatures.getOrganisation(s);
  }

  @Put('organisation')
  @RequirePermission('organisation.configure')
  setOrganisation(@CurrentSession() s: ActiveSession, @Body() b: unknown): Promise<SignatureView> {
    return this.signatures.setOrganisation(s, parse(b));
  }

  @Get('nodes/:nodeId')
  @RequirePermission('people.manage', 'nodeId')
  node(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId', ParseUUIDPipe) nodeId: string,
  ): Promise<SignatureView> {
    return this.signatures.getNode(s, nodeId);
  }

  @Put('nodes/:nodeId')
  @RequirePermission('people.manage', 'nodeId')
  setNode(
    @CurrentSession() s: ActiveSession,
    @Param('nodeId', ParseUUIDPipe) nodeId: string,
    @Body() b: unknown,
  ): Promise<SignatureView> {
    return this.signatures.setNode(s, nodeId, parse(b));
  }

  @Get('users/:userId')
  @RequirePermission('people.manage', 'anywhere')
  user(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('userId', ParseUUIDPipe) userId: string,
  ): Promise<SignatureView> {
    return this.signatures.getUser(s, access, userId);
  }

  @Put('users/:userId')
  @RequirePermission('people.manage', 'anywhere')
  setUser(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() b: unknown,
  ): Promise<SignatureView> {
    return this.signatures.setUser(s, access, userId, parse(b));
  }
}
