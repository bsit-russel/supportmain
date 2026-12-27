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
import {
  accentProblem,
  BACKGROUND_SLOTS,
  backgroundProblem,
  NO_BACKGROUNDS,
  slotMode,
  type BackgroundSlot,
  type Backgrounds,
  type ThemeView,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AccessModule } from '../access/access.module';
import { PermissionGuard, RequirePermission } from '../access/access.guard';
import { actorOf, recordAudit } from '../audit/audit';
import { AuthModule } from '../auth/auth.module';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

/**
 * The install's colours: the accent and the page and card colours
 * for light and dark mode. Everyone, signed in or not, may read them (the
 * sign-in screen uses them and they are only colours); only super admins change them.
 */
@Injectable()
export class ThemeService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  /**
   * The colours of the only organisation, for people who are not signed in yet. With more than
   * one organisation there is no single default, so the sign-in screen gets the built-in ones.
   */
  async publicView(): Promise<ThemeView> {
    const { rows } = await this.pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    const id = rows[0]?.id;
    if (!id) return { accent: null, backgrounds: { ...NO_BACKGROUNDS } };
    return withOrganisation(this.pool, id, (client) => this.read(client));
  }

  private async read(client: PoolClient): Promise<ThemeView> {
    const { rows } = await client.query<{ accent: string | null } & Backgrounds>(
      `SELECT accent, light_page AS "lightPage", light_card AS "lightCard",
              dark_page AS "darkPage", dark_card AS "darkCard"
         FROM theme_settings`,
    );
    const { accent = null, ...backgrounds } = rows[0] ?? {};
    return {
      accent: accent?.toLowerCase() ?? null,
      backgrounds: { ...NO_BACKGROUNDS, ...backgrounds },
    };
  }

  /** Changes only what is given; a row with nothing chosen is removed. */
  set(
    s: ActiveSession,
    change: { accent?: string | null; backgrounds?: Partial<Backgrounds> },
  ): Promise<ThemeView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      // Two admins saving at once must not undo each other's colours.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('theme:' || $1))", [
        s.organisationId,
      ]);
      const before = await this.read(client);
      const after: ThemeView = {
        accent:
          change.accent === undefined ? before.accent : (change.accent?.toLowerCase() ?? null),
        backgrounds: { ...before.backgrounds },
      };
      for (const slot of BACKGROUND_SLOTS) {
        const value = change.backgrounds?.[slot];
        if (value !== undefined) after.backgrounds[slot] = value?.toLowerCase() ?? null;
      }
      const flat = (v: ThemeView): Record<string, string | null> => ({
        accent: v.accent,
        ...v.backgrounds,
      });
      const [from, to] = [flat(before), flat(after)];
      const changed = Object.keys(to).filter((k) => from[k] !== to[k]);
      if (changed.length === 0) return before;
      const values = [after.accent, ...BACKGROUND_SLOTS.map((slot) => after.backgrounds[slot])];
      if (values.every((v) => v === null)) {
        await client.query('DELETE FROM theme_settings');
      } else {
        await client.query(
          `INSERT INTO theme_settings
             (organisation_id, accent, light_page, light_card, dark_page, dark_card)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (organisation_id) DO UPDATE
             SET accent = $2, light_page = $3, light_card = $4, dark_page = $5, dark_card = $6,
                 updated_at = now()`,
          [s.organisationId, ...values],
        );
      }
      await recordAudit(client, s.organisationId, {
        action: 'theme.changed',
        ...actorOf(s),
        details: {
          from: Object.fromEntries(changed.map((k) => [k, from[k]])),
          to: Object.fromEntries(changed.map((k) => [k, to[k]])),
        },
      });
      return after;
    });
  }
}

const colour = z.string().nullable().optional();
const themeBody = z
  .object({
    accent: colour,
    backgrounds: z
      .object({ lightPage: colour, lightCard: colour, darkPage: colour, darkCard: colour })
      .strict()
      .optional(),
  })
  .strict();

@Controller('theme')
export class ThemeController {
  constructor(private readonly theme: ThemeService) {}

  @Get()
  view(): Promise<ThemeView> {
    return this.theme.publicView();
  }

  @Put()
  @UseGuards(SignedInGuard, PermissionGuard)
  @RequirePermission('organisation.configure')
  save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<ThemeView> {
    const parsed = themeBody.safeParse(body);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      throw new BadRequestException('Choose a colour.');
    }
    const { accent, backgrounds } = parsed.data;
    if (typeof accent === 'string') {
      const problem = accentProblem(accent);
      if (problem) throw new BadRequestException(problem);
    }
    for (const [slot, value] of Object.entries(backgrounds ?? {})) {
      const problem =
        value == null ? null : backgroundProblem(slotMode(slot as BackgroundSlot), value);
      if (problem) throw new BadRequestException(problem);
    }
    return this.theme.set(s, parsed.data);
  }

  /** Back to the built-in colours, all of them. */
  @Delete()
  @HttpCode(200)
  @UseGuards(SignedInGuard, PermissionGuard)
  @RequirePermission('organisation.configure')
  reset(@CurrentSession() s: ActiveSession): Promise<ThemeView> {
    return this.theme.set(s, { accent: null, backgrounds: { ...NO_BACKGROUNDS } });
  }
}

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [ThemeController],
  providers: [ThemeService],
})
export class ThemeModule {}
