import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  CompanySlaView,
  SlaHours,
  SlaRecipient,
  SlaSettingsView,
  SlaTarget,
  UpdateCompanySlaRequest,
  UpdateSlaSettingsRequest,
  WorkItemPriority,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { weekProblem, type Week } from './calendar-math';
import { PRIORITIES, RECIPIENTS, ensureDefaults } from './sla';

const target = z
  .object({
    priority: z.enum(['urgent', 'high', 'medium', 'low']),
    responseMinutes: z.number().int().min(1).max(525_600),
    resolutionMinutes: z.number().int().min(1).max(525_600),
    clock: z.enum(['hours', 'always']),
  })
  .strict()
  .refine((t) => t.resolutionMinutes >= t.responseMinutes, {
    message: 'The resolution time can’t be shorter than the response time.',
  });

const hours = z
  .object({
    week: z.array(z.tuple([z.number(), z.number()]).nullable()),
    skipHolidays: z.boolean(),
  })
  .strict()
  .refine((h) => weekProblem(h.week) === null, {
    message: 'Each open day needs a start before its end, and at least one day must be open.',
  });

const recipients = z
  .array(z.enum(RECIPIENTS as [SlaRecipient, ...SlaRecipient[]]))
  .max(RECIPIENTS.length)
  .refine((r) => new Set(r).size === r.length, { message: 'List each person once.' });

const settingsBody = z
  .object({
    targets: z.array(target).length(4),
    hours,
    amberPercent: z.number().int().min(1).max(98),
    redPercent: z.number().int().min(2).max(99),
    amberNotify: recipients,
    redNotify: recipients,
    breachNotify: recipients,
  })
  .strict()
  .refine((b) => b.amberPercent < b.redPercent, {
    message: 'Amber has to come before red.',
  })
  .refine((b) => new Set(b.targets.map((t) => t.priority)).size === 4, {
    message: 'Give each of the four priorities one set of targets.',
  });

const companyBody = z
  .object({
    overrides: z.array(target).max(4),
    ownHours: hours.nullable(),
  })
  .strict()
  .refine((b) => new Set(b.overrides.map((t) => t.priority)).size === b.overrides.length, {
    message: 'Give each priority at most one set of targets.',
  });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new BadRequestException(parsed.error.issues[0]?.message ?? 'That is not valid.');
  }
  return parsed.data;
}

interface TargetRow {
  priority: WorkItemPriority;
  response_minutes: number;
  resolution_minutes: number;
  clock: 'hours' | 'always';
}

const toTarget = (r: TargetRow): SlaTarget => ({
  priority: r.priority,
  responseMinutes: r.response_minutes,
  resolutionMinutes: r.resolution_minutes,
  clock: r.clock,
});
const byPriority = (a: SlaTarget, b: SlaTarget) =>
  PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);

/** Reads and changes the SLA settings: the organisation's defaults and each customer's overrides. */
@Injectable()
export class SlaService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private async targets(client: PoolClient, companyId: string | null): Promise<SlaTarget[]> {
    const { rows } = await client.query<TargetRow>(
      `SELECT priority, response_minutes, resolution_minutes, clock FROM sla_targets
       WHERE company_id IS NOT DISTINCT FROM $1`,
      [companyId],
    );
    return rows.map(toTarget).sort(byPriority);
  }

  private async hoursOf(client: PoolClient, companyId: string | null): Promise<SlaHours | null> {
    const { rows } = await client.query<{ week: Week; skip_holidays: boolean }>(
      'SELECT week, skip_holidays FROM sla_calendars WHERE company_id IS NOT DISTINCT FROM $1',
      [companyId],
    );
    return rows[0]
      ? { week: rows[0].week as unknown as SlaHours['week'], skipHolidays: rows[0].skip_holidays }
      : null;
  }

  private async readSettings(client: PoolClient, organisationId: string): Promise<SlaSettingsView> {
    await ensureDefaults(client, organisationId);
    const { rows } = await client.query<{
      amber_percent: number;
      red_percent: number;
      amber_notify: SlaRecipient[];
      red_notify: SlaRecipient[];
      breach_notify: SlaRecipient[];
      time_zone: string;
    }>(
      `SELECT s.amber_percent, s.red_percent, s.amber_notify, s.red_notify, s.breach_notify,
              o.time_zone
       FROM sla_settings s JOIN organisations o ON o.id = s.organisation_id`,
    );
    const r = rows[0]!;
    return {
      timeZone: r.time_zone,
      targets: await this.targets(client, null),
      hours: (await this.hoursOf(client, null))!,
      amberPercent: r.amber_percent,
      redPercent: r.red_percent,
      amberNotify: r.amber_notify,
      redNotify: r.red_notify,
      breachNotify: r.breach_notify,
    };
  }

  getSettings(s: ActiveSession): Promise<SlaSettingsView> {
    return withOrganisation(this.pool, s.organisationId, (client) =>
      this.readSettings(client, s.organisationId),
    );
  }

  updateSettings(s: ActiveSession, input: unknown): Promise<SlaSettingsView> {
    const body: UpdateSlaSettingsRequest = parse(settingsBody, input) as UpdateSlaSettingsRequest;
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await ensureDefaults(client, s.organisationId);
      for (const t of body.targets) {
        await client.query(
          `UPDATE sla_targets SET response_minutes = $2, resolution_minutes = $3, clock = $4,
                  updated_at = now()
           WHERE company_id IS NULL AND priority = $1`,
          [t.priority, t.responseMinutes, t.resolutionMinutes, t.clock],
        );
      }
      await client.query(
        `UPDATE sla_calendars SET week = $1, skip_holidays = $2, updated_at = now()
         WHERE company_id IS NULL`,
        [JSON.stringify(body.hours.week), body.hours.skipHolidays],
      );
      await client.query(
        `UPDATE sla_settings SET amber_percent = $1, red_percent = $2, amber_notify = $3,
                red_notify = $4, breach_notify = $5, updated_at = now()`,
        [body.amberPercent, body.redPercent, body.amberNotify, body.redNotify, body.breachNotify],
      );
      // Every open ticket is worked out again (by the worker, in batches).
      // Only open clocks: how finished tickets went is history.
      await client.query('UPDATE ticket_sla SET stale = true WHERE resolution_breached IS NULL');
      await recordAudit(client, s.organisationId, {
        action: 'sla.settings_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: {
          targets: body.targets.map(
            (t) => `${t.priority} ${t.responseMinutes}/${t.resolutionMinutes} ${t.clock}`,
          ),
          amberPercent: body.amberPercent,
          redPercent: body.redPercent,
        },
      });
      return this.readSettings(client, s.organisationId);
    });
  }

  private async readCompany(
    client: PoolClient,
    organisationId: string,
    companyId: string,
  ): Promise<CompanySlaView> {
    await ensureDefaults(client, organisationId);
    const exists = await client.query('SELECT 1 FROM companies WHERE id = $1', [companyId]);
    if (!exists.rows[0]) throw new NotFoundException('That customer does not exist.');
    const overrides = await this.targets(client, companyId);
    const defaults = await this.targets(client, null);
    const own = await this.hoursOf(client, companyId);
    return {
      overrides,
      effective: defaults.map((d) => overrides.find((o) => o.priority === d.priority) ?? d),
      ownHours: own,
      effectiveHours: own ?? (await this.hoursOf(client, null))!,
    };
  }

  getCompany(s: ActiveSession, companyId: string): Promise<CompanySlaView> {
    return withOrganisation(this.pool, s.organisationId, (client) =>
      this.readCompany(client, s.organisationId, companyId),
    );
  }

  updateCompany(s: ActiveSession, companyId: string, input: unknown): Promise<CompanySlaView> {
    const body: UpdateCompanySlaRequest = parse(companyBody, input) as UpdateCompanySlaRequest;
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      const company = await client.query<{ name: string }>(
        'SELECT name FROM companies WHERE id = $1',
        [companyId],
      );
      if (!company.rows[0]) throw new NotFoundException('That customer does not exist.');
      await ensureDefaults(client, s.organisationId);
      await client.query('DELETE FROM sla_targets WHERE company_id = $1', [companyId]);
      for (const t of body.overrides) {
        await client.query(
          `INSERT INTO sla_targets (organisation_id, company_id, priority, response_minutes,
                                    resolution_minutes, clock)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            s.organisationId,
            companyId,
            t.priority,
            t.responseMinutes,
            t.resolutionMinutes,
            t.clock,
          ],
        );
      }
      if (body.ownHours) {
        await client.query(
          `INSERT INTO sla_calendars (organisation_id, company_id, week, skip_holidays)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (organisation_id, company_id)
           DO UPDATE SET week = EXCLUDED.week, skip_holidays = EXCLUDED.skip_holidays,
                         updated_at = now()`,
          [
            s.organisationId,
            companyId,
            JSON.stringify(body.ownHours.week),
            body.ownHours.skipHolidays,
          ],
        );
      } else {
        await client.query('DELETE FROM sla_calendars WHERE company_id = $1', [companyId]);
      }
      await client.query(
        `UPDATE ticket_sla SET stale = true WHERE resolution_breached IS NULL AND work_item_id IN (
           SELECT t.work_item_id FROM tickets t
           LEFT JOIN work_items w ON w.id = t.work_item_id
           LEFT JOIN requesters rq ON rq.id = w.requester_id
           WHERE COALESCE(t.company_id, rq.company_id) = $1)`,
        [companyId],
      );
      await recordAudit(client, s.organisationId, {
        action: 'sla.company_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: {
          company: company.rows[0].name,
          overrides: body.overrides.map(
            (t) => `${t.priority} ${t.responseMinutes}/${t.resolutionMinutes} ${t.clock}`,
          ),
          ownHours: body.ownHours !== null,
        },
      });
      return this.readCompany(client, s.organisationId, companyId);
    });
  }
}
