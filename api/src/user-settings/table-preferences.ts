import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { TablePreferences } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

/** The data tables whose columns a person can choose and resize. A fixed list, so nothing else is stored. */
export const TABLE_KEYS = [
  'agreements',
  'time-report',
  'timesheet-entries',
  'sla-breaches',
] as const;

const columnKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/);

/** Widths are percentages of the table, so they work at any screen size. */
const preferencesSchema = z
  .object({
    hidden: z.array(columnKey).max(40),
    widths: z.record(columnKey, z.number().min(2).max(100)),
  })
  .strict()
  .refine((v) => Object.keys(v.widths).length <= 40);

const EMPTY: TablePreferences = { hidden: [], widths: {} };

@Injectable()
export class TablePreferencesService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  get(s: ActiveSession, table: string): Promise<TablePreferences> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{ hidden: unknown; widths: unknown }>(
        'SELECT hidden, widths FROM table_preferences WHERE user_id = $1 AND table_key = $2',
        [s.userId, table],
      );
      const parsed = rows[0] ? preferencesSchema.safeParse(rows[0]) : null;
      return parsed?.success ? parsed.data : EMPTY;
    });
  }

  save(s: ActiveSession, table: string, value: TablePreferences): Promise<TablePreferences> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `INSERT INTO table_preferences (organisation_id, user_id, table_key, hidden, widths)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
         ON CONFLICT (organisation_id, user_id, table_key)
         DO UPDATE SET hidden = $4::jsonb, widths = $5::jsonb, updated_at = now()`,
        [
          s.organisationId,
          s.userId,
          table,
          JSON.stringify(value.hidden),
          JSON.stringify(value.widths),
        ],
      );
      return value;
    });
  }
}

/** A person's own column choices for a data table. Everyone signed in has them and only sees their own. */
@Controller('table-preferences')
@UseGuards(SignedInGuard)
export class TablePreferencesController {
  constructor(private readonly preferences: TablePreferencesService) {}

  private key(table: string): string {
    if (!(TABLE_KEYS as readonly string[]).includes(table)) {
      throw new BadRequestException('That table has no column settings.');
    }
    return table;
  }

  @Get(':table')
  get(@CurrentSession() s: ActiveSession, @Param('table') table: string) {
    return this.preferences.get(s, this.key(table));
  }

  @Put(':table')
  save(@CurrentSession() s: ActiveSession, @Param('table') table: string, @Body() body: unknown) {
    const parsed = preferencesSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Those column settings are not valid.');
    return this.preferences.save(s, this.key(table), parsed.data);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [TablePreferencesController],
  providers: [TablePreferencesService],
})
export class TablePreferencesModule {}
