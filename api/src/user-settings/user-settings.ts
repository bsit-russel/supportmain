import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { UpdateUserSettings, UserSettings } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

export const DEFAULT_SETTINGS: UserSettings = { nativeScrollbars: false, planView: 'board' };

const settingsSchema = z
  .object({ nativeScrollbars: z.boolean(), planView: z.enum(['list', 'board']) })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0);

@Injectable()
export class UserSettingsService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  get(s: ActiveSession): Promise<UserSettings> {
    return withOrganisation(this.pool, s.organisationId, (client) => this.read(client, s.userId));
  }

  private async read(client: PoolClient, userId: string): Promise<UserSettings> {
    const { rows } = await client.query<{ native_scrollbars: boolean; plan_view: string }>(
      'SELECT native_scrollbars, plan_view FROM user_settings WHERE user_id = $1',
      [userId],
    );
    return rows[0]
      ? {
          nativeScrollbars: rows[0].native_scrollbars,
          planView: rows[0].plan_view === 'list' ? 'list' : 'board',
        }
      : DEFAULT_SETTINGS;
  }

  /** Changes only the options that are sent; the rest stay as they were. */
  save(s: ActiveSession, change: UpdateUserSettings): Promise<UserSettings> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const next = { ...(await this.read(client, s.userId)), ...change };
      await client.query(
        `INSERT INTO user_settings (organisation_id, user_id, native_scrollbars, plan_view)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organisation_id, user_id)
         DO UPDATE SET native_scrollbars = $3, plan_view = $4, updated_at = now()`,
        [s.organisationId, s.userId, next.nativeScrollbars, next.planView],
      );
      return next;
    });
  }
}

/** A person's own settings. Everyone signed in has them and only ever sees their own. */
@Controller('user-settings')
@UseGuards(SignedInGuard)
export class UserSettingsController {
  constructor(private readonly settings: UserSettingsService) {}

  @Get()
  get(@CurrentSession() s: ActiveSession): Promise<UserSettings> {
    return this.settings.get(s);
  }

  @Put()
  save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<UserSettings> {
    const parsed = settingsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Those settings are not valid.');
    }
    return this.settings.save(s, parsed.data);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [UserSettingsController],
  providers: [UserSettingsService],
})
export class UserSettingsModule {}
