import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { TicketListPrefs } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

export const LAYOUTS = ['card', 'classic', 'compact', 'table', 'inbox'] as const;
export const COLUMNS = [
  'reference',
  'contact',
  'subject',
  'status',
  'priority',
  'type',
  'channel',
  'team',
  'assignee',
  'company',
  'site',
  'tags',
  'due',
  'scheduled',
  'created',
  'updated',
  'closed',
  'timeSpent',
] as const;
/** Widths can be set for the table's columns and for Classic and Compact's five (list_*). */
const WIDTH_KEYS: string[] = [
  ...COLUMNS,
  'list_reference',
  'list_status',
  'list_priority',
  'list_assignee',
  'list_updated',
];
const SORT_COLUMNS = [
  'reference',
  'subject',
  'requester',
  'status',
  'priority',
  'type',
  'channel',
  'team',
  'assignee',
  'company',
  'site',
  'due',
  'scheduled',
  'created',
  'updated',
  'closed',
] as const;
/** The table shows at most 15 columns, Contact and Subject among them. */
export const MAX_COLUMNS = 15;
export const REQUIRED_COLUMNS = ['reference', 'contact', 'subject'] as const;

export const DEFAULT_PREFS: TicketListPrefs = {
  layout: 'card',
  vipFirst: false,
  columns: [
    'reference',
    'contact',
    'subject',
    'status',
    'priority',
    'team',
    'assignee',
    'created',
    'updated',
  ],
  wrap: false,
  widths: {},
  sortColumn: null,
  sortDir: 'asc',
};

export const prefsSchema = z
  .object({
    layout: z.enum(LAYOUTS),
    vipFirst: z.boolean(),
    columns: z
      .array(z.enum(COLUMNS))
      .max(MAX_COLUMNS)
      .refine((c) => new Set(c).size === c.length)
      .refine((c) => REQUIRED_COLUMNS.every((r) => c.includes(r))),
    wrap: z.boolean(),
    widths: z
      .record(z.string(), z.number().int().min(60).max(800))
      .refine((w) => Object.keys(w).every((k) => WIDTH_KEYS.includes(k))),
    sortColumn: z.enum(SORT_COLUMNS).nullable(),
    sortDir: z.enum(['asc', 'desc']),
  })
  .strict();

/** Stored settings with anything missing or no longer valid replaced by the defaults. */
export function withDefaults(stored: unknown): TicketListPrefs {
  const merged: Record<string, unknown> = {
    ...DEFAULT_PREFS,
    ...(typeof stored === 'object' && stored ? stored : {}),
  };
  // Settings saved before Ticket, Contact and Subject were fixed columns: add them back.
  if (Array.isArray(merged.columns)) {
    const cols = merged.columns as string[];
    const missing = REQUIRED_COLUMNS.filter((r) => !cols.includes(r));
    if (missing.length) {
      const first = cols.includes('reference') ? [] : ['reference'];
      const rest = missing.filter((m) => m !== 'reference');
      const withRef = [...first, ...cols];
      const at = withRef.indexOf('reference') + 1;
      merged.columns = [...withRef.slice(0, at), ...rest, ...withRef.slice(at)];
    }
  }
  const parsed = prefsSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_PREFS;
}

@Injectable()
export class ListPreferencesService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  get(s: ActiveSession): Promise<TicketListPrefs> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{ prefs: unknown }>(
        'SELECT prefs FROM ticket_list_preferences WHERE user_id = $1',
        [s.userId],
      );
      return withDefaults(rows[0]?.prefs);
    });
  }

  async save(s: ActiveSession, prefs: TicketListPrefs): Promise<TicketListPrefs> {
    await withOrganisation(this.pool, s.organisationId, (client) =>
      client.query(
        `INSERT INTO ticket_list_preferences (organisation_id, user_id, prefs)
         VALUES ($1, $2, $3)
         ON CONFLICT (organisation_id, user_id) DO UPDATE SET prefs = $3, updated_at = now()`,
        [s.organisationId, s.userId, JSON.stringify(prefs)],
      ),
    );
    return prefs;
  }
}

/** A person's own list look. Everyone signed in has one, and only ever sees their own. */
@Controller('ticket-list-preferences')
@UseGuards(SignedInGuard)
export class ListPreferencesController {
  constructor(private readonly prefs: ListPreferencesService) {}

  @Get()
  get(@CurrentSession() s: ActiveSession): Promise<TicketListPrefs> {
    return this.prefs.get(s);
  }

  @Put()
  save(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<TicketListPrefs> {
    const parsed = prefsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Those display options are not valid (up to 15 columns).');
    }
    return this.prefs.save(s, parsed.data);
  }
}
