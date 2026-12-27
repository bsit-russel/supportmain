import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  Post,
  Put,
  UseGuards,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { QuickTimer, QuickTimerResponse } from '@supportmain/shared';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { NotificationsService } from '../realtime/notifications.service';

/** A countdown is for quick use: a minute to a day. */
export const MAX_COUNTDOWN_SECONDS = 24 * 60 * 60;

/** An alarm further away than this is not "quick use". */
const MAX_ALARM_AHEAD_MS = 25 * 60 * 60 * 1000;

/** How often the API looks for timers that have run out. */
const SWEEP_EVERY_MS = 5_000;

/** A timer that rang more than this long ago (the server was down) stays quiet. */
const TOO_LATE = '1 hour';

const startSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('countdown'),
      seconds: z.number().int().min(1).max(MAX_COUNTDOWN_SECONDS),
    })
    .strict(),
  // The browser works out the next time the clock reads the chosen hour and minute.
  z.object({ kind: z.literal('alarm'), at: z.string().datetime({ offset: true }) }).strict(),
]);

interface Row {
  kind: 'countdown' | 'alarm';
  fires_at: Date | null;
  remaining_ms: number | null;
  notified_at: Date | null;
  now: Date;
}

export function viewOf(row: Row | undefined): QuickTimer | null {
  if (!row) return null;
  // One that ran out too long ago for the sweep to ring counts as done, so it never sits "running".
  const stale = row.fires_at !== null && row.now.getTime() - row.fires_at.getTime() > 3_600_000;
  const state =
    row.remaining_ms !== null ? 'paused' : row.notified_at || stale ? 'done' : 'running';
  return {
    kind: row.kind,
    state,
    firesAt: row.fires_at?.toISOString() ?? null,
    remainingMs: row.remaining_ms,
    serverNow: row.now.toISOString(),
  };
}

const wrap = (timer: QuickTimer | null): QuickTimerResponse => ({ timer });

@Injectable()
export class QuickTimerService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private run<T>(s: ActiveSession, work: Parameters<typeof withOrganisation<T>>[2]): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  get(s: ActiveSession): Promise<QuickTimer | null> {
    return this.run(s, async (client) => {
      const { rows } = await client.query<Row>(
        'SELECT kind, fires_at, remaining_ms, notified_at, now() FROM quick_timers WHERE user_id = $1',
        [s.userId],
      );
      return viewOf(rows[0]);
    });
  }

  /** Starts a timer, replacing whatever the person had (they only ever have one). */
  start(s: ActiveSession, input: z.infer<typeof startSchema>): Promise<QuickTimer | null> {
    return this.run(s, async (client) => {
      const firesAt =
        input.kind === 'countdown'
          ? (
              await client.query<{ t: Date }>("SELECT now() + $1 * interval '1 second' AS t", [
                input.seconds,
              ])
            ).rows[0]!.t
          : new Date(input.at);
      if (input.kind === 'alarm') {
        const { rows } = await client.query<{ now: Date }>('SELECT now()');
        const ahead = firesAt.getTime() - rows[0]!.now.getTime();
        if (ahead <= 0 || ahead > MAX_ALARM_AHEAD_MS) {
          throw new BadRequestException('Choose a time within the next day.');
        }
      }
      await client.query(
        `INSERT INTO quick_timers (organisation_id, user_id, kind, fires_at, remaining_ms, notified_at)
         VALUES ($1, $2, $3, $4, NULL, NULL)
         ON CONFLICT (organisation_id, user_id) DO UPDATE
           SET kind = $3, fires_at = $4, remaining_ms = NULL, notified_at = NULL, updated_at = now()`,
        [s.organisationId, s.userId, input.kind, firesAt],
      );
      const { rows } = await client.query<Row>(
        'SELECT kind, fires_at, remaining_ms, notified_at, now() FROM quick_timers WHERE user_id = $1',
        [s.userId],
      );
      return viewOf(rows[0]);
    });
  }

  /** Pauses a running countdown (an alarm is a clock time, so it cannot be paused). */
  pause(s: ActiveSession): Promise<QuickTimer | null> {
    return this.run(s, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE quick_timers
         SET remaining_ms = GREATEST(0, (extract(epoch FROM fires_at - now()) * 1000)::int),
             fires_at = NULL, updated_at = now()
         WHERE user_id = $1 AND kind = 'countdown' AND fires_at IS NOT NULL
           AND notified_at IS NULL AND fires_at > now()`,
        [s.userId],
      );
      if (!rowCount) throw new ConflictException('There is no running countdown to pause.');
      const { rows } = await client.query<Row>(
        'SELECT kind, fires_at, remaining_ms, notified_at, now() FROM quick_timers WHERE user_id = $1',
        [s.userId],
      );
      return viewOf(rows[0]);
    });
  }

  resume(s: ActiveSession): Promise<QuickTimer | null> {
    return this.run(s, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE quick_timers
         SET fires_at = now() + remaining_ms * interval '1 millisecond', remaining_ms = NULL,
             notified_at = NULL, updated_at = now()
         WHERE user_id = $1 AND remaining_ms IS NOT NULL`,
        [s.userId],
      );
      if (!rowCount) throw new ConflictException('There is no paused countdown to resume.');
      const { rows } = await client.query<Row>(
        'SELECT kind, fires_at, remaining_ms, notified_at, now() FROM quick_timers WHERE user_id = $1',
        [s.userId],
      );
      return viewOf(rows[0]);
    });
  }

  async cancel(s: ActiveSession): Promise<void> {
    await this.run(s, (client) =>
      client.query('DELETE FROM quick_timers WHERE user_id = $1', [s.userId]),
    );
  }
}

/** A person's own quick timer. Everyone signed in has one; nobody sees anyone else's. */
@Controller('quick-timer')
@UseGuards(SignedInGuard)
export class QuickTimerController {
  constructor(private readonly timers: QuickTimerService) {}

  @Get()
  get(@CurrentSession() s: ActiveSession): Promise<QuickTimerResponse> {
    return this.timers.get(s).then(wrap);
  }

  @Put()
  start(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<QuickTimerResponse> {
    const parsed = startSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('That timer is not valid.');
    return this.timers.start(s, parsed.data).then(wrap);
  }

  @Post('pause')
  @HttpCode(200)
  pause(@CurrentSession() s: ActiveSession): Promise<QuickTimerResponse> {
    return this.timers.pause(s).then(wrap);
  }

  @Post('resume')
  @HttpCode(200)
  resume(@CurrentSession() s: ActiveSession): Promise<QuickTimerResponse> {
    return this.timers.resume(s).then(wrap);
  }

  @Delete()
  @HttpCode(204)
  cancel(@CurrentSession() s: ActiveSession): Promise<void> {
    return this.timers.cancel(s);
  }
}

/**
 * Tells people when their quick timer rings: a bell notification and a push message, so it works
 * with the tab closed. Claimed in the database (`notified_at`) before it is sent, so several API
 * processes are safe and each rings once.
 */
@Injectable()
export class QuickTimerSweep implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('QuickTimers');
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Rings every timer that has run out, in every organisation. Returns how many. */
  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let rang = 0;
    try {
      const { rows } = await this.pool.query<{ id: string }>('SELECT app_organisation_ids() AS id');
      for (const org of rows) {
        try {
          rang += await this.sweepOrganisation(org.id);
        } catch (error) {
          this.log.warn(`Quick timers failed for one organisation: ${String(error)}`);
        }
      }
    } catch (error) {
      this.log.warn(`Quick timer sweep failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
    return rang;
  }

  private async sweepOrganisation(organisationId: string): Promise<number> {
    const due = await withOrganisation(this.pool, organisationId, async (client) => {
      const { rows } = await client.query<{ user_id: string; kind: 'countdown' | 'alarm' }>(
        `UPDATE quick_timers t SET notified_at = now()
         WHERE t.fires_at <= now() AND t.notified_at IS NULL
           AND t.fires_at > now() - interval '${TOO_LATE}'
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id AND u.status = 'active')
         RETURNING t.user_id, t.kind`,
      );
      return rows;
    });
    if (due.length > 0) {
      await this.notifications.notify(
        due.map((t) => ({
          organisationId,
          userId: t.user_id,
          kind: 'reminder' as const,
          title: t.kind === 'alarm' ? 'Alarm' : 'Timer finished',
          body: t.kind === 'alarm' ? 'Your alarm is ringing.' : 'Your timer has run out.',
          url: '/',
        })),
      );
    }
    return due.length;
  }
}
