import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { TicketTypeAdminList } from '@supportmain/shared';
import { z } from 'zod';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { TicketTypesService } from './ticket-types.service';

const uuid = z.string().uuid();
const name = z.string().trim().min(1).max(60);

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const NAME_MESSAGE = 'Enter a name of up to 60 characters.';

/** Ticket type settings. Organisation settings, so super admins only. */
@Controller('admin/ticket-types')
@UseGuards(SignedInGuard, PermissionGuard)
@RequirePermission('organisation.configure')
export class TicketTypesController {
  constructor(private readonly types: TicketTypesService) {}

  @Get()
  list(@CurrentSession() s: ActiveSession): Promise<TicketTypeAdminList> {
    return this.types.list(s);
  }

  @Post()
  add(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<TicketTypeAdminList> {
    return this.types.add(s, parse(z.object({ name }), body, NAME_MESSAGE).name);
  }

  @Put('order')
  reorder(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<TicketTypeAdminList> {
    const { ids } = parse(
      z.object({ ids: z.array(uuid).max(200) }),
      body,
      'That order is not valid.',
    );
    return this.types.reorder(s, ids);
  }

  @Patch(':id')
  async change(
    @CurrentSession() s: ActiveSession,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<TicketTypeAdminList> {
    const typeId = parse(uuid, id, 'That ticket type does not exist.');
    const input = parse(
      z.object({ name: name.optional(), retired: z.boolean().optional() }).strict(),
      body,
      NAME_MESSAGE,
    );
    if (input.name !== undefined && input.retired !== undefined) {
      throw new BadRequestException('Rename or retire in separate steps.');
    }
    let result: TicketTypeAdminList | undefined;
    if (input.name !== undefined) result = await this.types.rename(s, typeId, input.name);
    if (input.retired !== undefined) result = await this.types.setRetired(s, typeId, input.retired);
    return result ?? this.types.list(s);
  }
}
