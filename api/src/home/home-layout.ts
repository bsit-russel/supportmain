import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { HomeLayout, HomeModuleId, HomeWidget } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { QuickTimerController, QuickTimerService, QuickTimerSweep } from './quick-timer';

/** The modules that exist. The web app decides who is offered which (permissions). */
export const HOME_MODULES: HomeModuleId[] = [
  'upcoming',
  'my-tickets',
  'ticket-counts',
  'pool',
  'unassigned',
  'audit',
  'clock',
  'timer',
];

/** Sizes are whole blocks; each module's own minimum and maximum are enforced by the page. */
export const MAX_BLOCKS = 12;

/** The furthest column or row a saved spot may name; anything past the screen just flows. */
export const MAX_POSITION = 60;

export const widgetsSchema = z
  .array(
    z
      .object({
        id: z.enum(HOME_MODULES as [HomeModuleId, ...HomeModuleId[]]),
        w: z.number().int().min(1).max(MAX_BLOCKS),
        h: z.number().int().min(1).max(MAX_BLOCKS),
        col: z.number().int().min(0).max(MAX_POSITION).optional(),
        row: z.number().int().min(0).max(MAX_POSITION).optional(),
      })
      .strict(),
  )
  .max(HOME_MODULES.length)
  .refine((w) => new Set(w.map((x) => x.id)).size === w.length);

/** Stored widgets, or null when nothing valid is stored (the default layout applies). */
export function validStored(stored: unknown): HomeWidget[] | null {
  // A module that has since been retired (Notifications was) is simply dropped.
  const known = Array.isArray(stored)
    ? stored.filter(
        (w: unknown) =>
          typeof w === 'object' &&
          w !== null &&
          HOME_MODULES.includes((w as { id: HomeModuleId }).id),
      )
    : stored;
  const parsed = widgetsSchema.safeParse(known);
  return parsed.success ? parsed.data : null;
}

@Injectable()
export class HomeLayoutService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  get(s: ActiveSession): Promise<HomeLayout> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{ widgets: unknown }>(
        'SELECT widgets FROM home_layouts WHERE user_id = $1',
        [s.userId],
      );
      return { widgets: rows[0] ? validStored(rows[0].widgets) : null };
    });
  }

  async save(s: ActiveSession, widgets: HomeWidget[]): Promise<HomeLayout> {
    await withOrganisation(this.pool, s.organisationId, (client) =>
      client.query(
        `INSERT INTO home_layouts (organisation_id, user_id, widgets)
         VALUES ($1, $2, $3)
         ON CONFLICT (organisation_id, user_id) DO UPDATE SET widgets = $3, updated_at = now()`,
        [s.organisationId, s.userId, JSON.stringify(widgets)],
      ),
    );
    return { widgets };
  }

  async reset(s: ActiveSession): Promise<HomeLayout> {
    await withOrganisation(this.pool, s.organisationId, (client) =>
      client.query('DELETE FROM home_layouts WHERE user_id = $1', [s.userId]),
    );
    return { widgets: null };
  }
}

/**
 * A person's own Home dashboard. Everyone signed in has one and only ever sees their own.
 * The layout only chooses what is shown: the data inside each widget is still checked by the
 * endpoint it comes from, so a saved layout can never grant access to anything.
 */
@Controller('home-layout')
@UseGuards(SignedInGuard)
export class HomeLayoutController {
  constructor(private readonly layouts: HomeLayoutService) {}

  @Get()
  get(@CurrentSession() s: ActiveSession): Promise<HomeLayout> {
    return this.layouts.get(s);
  }

  @Put()
  save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<HomeLayout> {
    const parsed = z.object({ widgets: widgetsSchema }).strict().safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('That Home layout is not valid.');
    }
    return this.layouts.save(s, parsed.data.widgets);
  }

  @Delete()
  @HttpCode(200)
  reset(@CurrentSession() s: ActiveSession): Promise<HomeLayout> {
    return this.layouts.reset(s);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [HomeLayoutController, QuickTimerController],
  providers: [HomeLayoutService, QuickTimerService, QuickTimerSweep],
})
export class HomeModule {}
