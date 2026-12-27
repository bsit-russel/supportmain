import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AgreementType, TimeEntryRequest, TimeEntryView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import type { Access } from '../access/permissions';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { billableDefault } from '../timesheets/blocks';
import { recordChanges } from './history';
import { formatReference, type ReferencePrefix } from './references';
import { TicketsService } from './tickets.service';

export interface TimeClash {
  reference: string;
  startedAt: string;
  endedAt: string;
}

export type TimeCheck = { ok: true } | { ok: false; reason: string; clash?: TimeClash };

/** Clocks differ a little; an entry may end up to this far in the future. */
const FUTURE_GRACE_MS = 5 * 60 * 1000;

interface Row {
  id: string;
  user_id: string;
  user_name: string;
  started_at: Date;
  ended_at: Date;
  duration_minutes: number;
  billable: boolean;
  on_site: boolean;
  travel_km: string | null;
  note: string | null;
  context: string | null;
  message_id: string | null;
}

function toView(row: Row): TimeEntryView {
  return {
    id: row.id,
    user: { id: row.user_id, displayName: row.user_name },
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at.toISOString(),
    durationMinutes: row.duration_minutes,
    billable: row.billable,
    onSite: row.on_site,
    travelKm: row.travel_km === null ? null : Number(row.travel_km),
    note: row.note,
    context: row.context,
    messageId: row.message_id,
  };
}

/** What the history shows for an entry. */
const summary = (e: TimeEntryView) => ({
  id: e.id,
  user: e.user.displayName,
  startedAt: e.startedAt,
  endedAt: e.endedAt,
  minutes: e.durationMinutes,
  billable: e.billable,
  onSite: e.onSite,
  travelKm: e.travelKm,
});

const SELECT = `
  SELECT e.id, e.user_id, u.display_name AS user_name, e.started_at, e.ended_at,
         e.duration_minutes, e.billable, e.on_site, e.travel_km, e.note,
         left(m.body, 120) AS context, e.message_id
  FROM time_entries e JOIN users u ON u.id = e.user_id
  LEFT JOIN messages m ON m.id = e.message_id`;

/** Kilometres as stored: one decimal, never negative; empty or zero means none. */
export function travelValue(km: number | null | undefined): number | null {
  if (km === null || km === undefined || !Number.isFinite(km) || km <= 0) return null;
  return Math.min(2000, Math.round(km * 10) / 10);
}

/** Checks the times make sense, before the database's own checks. */
export function checkTimes(startedAt: Date, endedAt: Date, now = new Date()): void {
  if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
    throw new BadRequestException('Enter a start and an end time.');
  }
  if (endedAt <= startedAt) throw new BadRequestException('The end must be after the start.');
  if (endedAt.getTime() - startedAt.getTime() > 24 * 60 * 60 * 1000) {
    throw new BadRequestException('One entry can cover at most 24 hours.');
  }
  if (endedAt.getTime() > now.getTime() + FUTURE_GRACE_MS) {
    throw new BadRequestException('Time can only be logged once it has been spent.');
  }
}

/**
 * Time logged on tickets. Anyone who can see a ticket sees its time. People log their own
 * time only, and can change or remove their own entries; a super admin can change or
 * remove anyone's. Every change is kept in the ticket's history, because time is billed.
 */
@Injectable()
export class TimeService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly tickets: TicketsService,
  ) {}

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  list(s: ActiveSession, access: Access, ticket: string): Promise<TimeEntryView[]> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolveWorkable(client, s, access, ticket);
      const { rows } = await client.query<Row>(
        `${SELECT} WHERE e.work_item_id = $1 ORDER BY e.started_at, e.id`,
        [id],
      );
      return rows.map(toView);
    });
  }

  /** The end of the person's latest entry that has on any ticket. */
  lastEnd(s: ActiveSession, access: Access, ticket: string): Promise<{ endedAt: string | null }> {
    return this.run(s, async (client) => {
      await this.tickets.resolveWorkable(client, s, access, ticket);
      const { rows } = await client.query<{ ended: Date | null }>(
        'SELECT max(ended_at) AS ended FROM time_entries WHERE user_id = $1',
        [s.userId],
      );
      return { endedAt: rows[0]?.ended?.toISOString() ?? null };
    });
  }

  /** The person's own entry that overlaps these times, if any (on any ticket). */
  private async findOverlap(
    client: PoolClient,
    userId: string,
    startedAt: Date,
    endedAt: Date,
    exceptId: string | null,
    lock = true,
  ): Promise<TimeClash | null> {
    // Serialise one person's entries, so two at once can't both pass the check. NO KEY UPDATE
    // doesn't clash with the foreign-key locks a message insert takes on the same row.
    if (lock) await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    const { rows } = await client.query<{
      prefix: ReferencePrefix | null;
      number: number;
      started_at: Date;
      ended_at: Date;
    }>(
      `SELECT r.prefix, r.number, e.started_at, e.ended_at
       FROM time_entries e
       LEFT JOIN work_item_references r ON r.work_item_id = e.work_item_id AND r.is_current
       WHERE e.user_id = $1 AND e.started_at < $3 AND e.ended_at > $2
         AND ($4::uuid IS NULL OR e.id <> $4)
       ORDER BY e.started_at LIMIT 1`,
      [userId, startedAt, endedAt, exceptId],
    );
    const r = rows[0];
    return r
      ? {
          reference: r.prefix
            ? formatReference({ prefix: r.prefix, number: Number(r.number) })
            : 'another ticket',
          startedAt: r.started_at.toISOString(),
          endedAt: r.ended_at.toISOString(),
        }
      : null;
  }

  /** Refuses times that overlap another entry of the same person (on any ticket). */
  private async checkOverlap(
    client: PoolClient,
    userId: string,
    startedAt: Date,
    endedAt: Date,
    exceptId: string | null,
  ): Promise<void> {
    if (await this.findOverlap(client, userId, startedAt, endedAt, exceptId)) {
      throw new ConflictException('That overlaps time already logged for the same person.');
    }
  }

  /**
   * Whether time could be logged now, without saving anything: the reply box asks before it
   * sends, so a clash can be fixed first.
   */
  check(
    s: ActiveSession,
    access: Access,
    ticket: string,
    input: TimeEntryRequest,
  ): Promise<TimeCheck> {
    const startedAt = new Date(input.startedAt);
    const endedAt = new Date(input.endedAt);
    try {
      checkTimes(startedAt, endedAt);
    } catch (e) {
      if (e instanceof BadRequestException)
        return Promise.resolve({ ok: false, reason: e.message });
      throw e;
    }
    return this.run(s, async (client) => {
      await this.tickets.resolveForChange(client, s, access, ticket);
      const clash = await this.findOverlap(client, s.userId, startedAt, endedAt, null, false);
      return clash
        ? { ok: false, reason: `That overlaps time you logged on ${clash.reference}.`, clash }
        : { ok: true };
    });
  }

  /**
   * Saves time logged with a reply or note, inside the message's own transaction. Without a
   * message the time would have no context, which billing needs.
   */
  async addWithMessage(
    client: PoolClient,
    s: ActiveSession,
    workItemId: string,
    messageId: string,
    input: TimeEntryRequest,
  ): Promise<TimeEntryView> {
    const startedAt = new Date(input.startedAt);
    const endedAt = new Date(input.endedAt);
    checkTimes(startedAt, endedAt);
    await this.checkOverlap(client, s.userId, startedAt, endedAt, null);
    return this.insert(client, s, workItemId, input, messageId);
  }

  /**
   * Time logged when a project subtask is completed: only how long
   * was spent matters, not when, so it ends now and is not checked for overlap with the
   * person's other time. It is still saved with its note and always belongs to the signed-in
   * person.
   */
  async addDurationWithMessage(
    client: PoolClient,
    s: ActiveSession,
    workItemId: string,
    messageId: string,
    minutes: number,
    billable: boolean | undefined,
  ): Promise<TimeEntryView> {
    const endedAt = new Date();
    const startedAt = new Date(endedAt.getTime() - minutes * 60_000);
    checkTimes(startedAt, endedAt);
    return this.insert(
      client,
      s,
      workItemId,
      { startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), billable },
      messageId,
    );
  }

  private async insert(
    client: PoolClient,
    s: ActiveSession,
    workItemId: string,
    input: TimeEntryRequest,
    messageId: string | null,
  ): Promise<TimeEntryView> {
    const billable = input.billable ?? (await billableDefault(client, workItemId)).billable;
    const onSite = input.onSite ?? false;
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO time_entries (organisation_id, work_item_id, user_id, started_at, ended_at,
                                 billable, on_site, travel_km, note, message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        s.organisationId,
        workItemId,
        s.userId,
        new Date(input.startedAt),
        new Date(input.endedAt),
        billable,
        onSite,
        onSite ? travelValue(input.travelKm) : null,
        input.note?.trim() || null,
        messageId,
      ],
    );
    const entry = await this.load(client, rows[0]!.id);
    await recordChanges(client, s.organisationId, workItemId, s.userId, [
      { change: 'time', from: null, to: summary(entry) },
    ]);
    return entry;
  }

  /** What a new entry on this ticket starts as, from the customer's agreement. */
  defaults(
    s: ActiveSession,
    access: Access,
    ticket: string,
  ): Promise<{ billable: boolean; agreement: AgreementType | null }> {
    return this.run(s, async (client) => {
      const id = await this.tickets.resolveWorkable(client, s, access, ticket);
      const d = await billableDefault(client, id);
      return { billable: d.billable, agreement: d.agreement };
    });
  }

  add(
    s: ActiveSession,
    access: Access,
    ticket: string,
    input: TimeEntryRequest,
  ): Promise<TimeEntryView> {
    const startedAt = new Date(input.startedAt);
    const endedAt = new Date(input.endedAt);
    checkTimes(startedAt, endedAt);
    return this.run(s, async (client) => {
      const workItemId = await this.tickets.resolveForChange(client, s, access, ticket);
      await this.checkOverlap(client, s.userId, startedAt, endedAt, null);
      return this.insert(client, s, workItemId, input, null);
    });
  }

  private async load(client: PoolClient, id: string): Promise<TimeEntryView> {
    const { rows } = await client.query<Row>(`${SELECT} WHERE e.id = $1`, [id]);
    if (!rows[0]) throw new NotFoundException('No such time entry.');
    return toView(rows[0]);
  }

  /** Finds an entry on a visible ticket that the person may change. */
  private async editable(
    client: PoolClient,
    s: ActiveSession,
    access: Access,
    ticket: string,
    entryId: string,
  ): Promise<{ workItemId: string; entry: TimeEntryView }> {
    const workItemId = await this.tickets.resolveForChange(client, s, access, ticket);
    if (!/^[0-9a-f-]{36}$/i.test(entryId)) throw new NotFoundException('No such time entry.');
    const { rows } = await client.query<Row>(
      `${SELECT} WHERE e.id = $1 AND e.work_item_id = $2 FOR UPDATE OF e`,
      [entryId, workItemId],
    );
    if (!rows[0]) throw new NotFoundException('No such time entry.');
    const entry = toView(rows[0]);
    if (entry.user.id !== s.userId && !access.globalAdmin) {
      throw new ForbiddenException('Only the person who logged this time can change it.');
    }
    return { workItemId, entry };
  }

  /** Time in a month that has been closed for billing can't be changed or removed. */
  private async refuseIfClosed(client: PoolClient, entryId: string): Promise<void> {
    const { rows } = await client.query('SELECT 1 FROM block_cover_frozen WHERE entry_id = $1', [
      entryId,
    ]);
    if (rows.length > 0) {
      throw new ConflictException(
        'This time is in a month that has been closed for billing, so it cannot be changed or removed. Add a new entry to correct it.',
      );
    }
  }

  update(
    s: ActiveSession,
    access: Access,
    ticket: string,
    entryId: string,
    input: Partial<TimeEntryRequest>,
  ): Promise<TimeEntryView> {
    return this.run(s, async (client) => {
      const { workItemId, entry } = await this.editable(client, s, access, ticket, entryId);
      const startedAt = new Date(input.startedAt ?? entry.startedAt);
      const endedAt = new Date(input.endedAt ?? entry.endedAt);
      checkTimes(startedAt, endedAt);
      await this.checkOverlap(client, entry.user.id, startedAt, endedAt, entry.id);
      const billable = input.billable ?? entry.billable;
      const billingChanged =
        startedAt.getTime() !== new Date(entry.startedAt).getTime() ||
        endedAt.getTime() !== new Date(entry.endedAt).getTime() ||
        billable !== entry.billable ||
        (input.onSite ?? entry.onSite) !== entry.onSite ||
        (input.travelKm !== undefined && input.travelKm !== entry.travelKm);
      if (billingChanged) await this.refuseIfClosed(client, entry.id);
      await client.query(
        `UPDATE time_entries SET started_at = $2, ended_at = $3, billable = $4, on_site = $5,
                travel_km = $6, note = $7,
                updated_at = now() WHERE id = $1`,
        [
          entry.id,
          startedAt,
          endedAt,
          billable,
          input.onSite ?? entry.onSite,
          (input.onSite ?? entry.onSite)
            ? travelValue(input.travelKm === undefined ? entry.travelKm : input.travelKm)
            : null,
          input.note === undefined ? entry.note : input.note?.trim() || null,
        ],
      );
      const after = await this.load(client, entry.id);
      if (JSON.stringify(summary(entry)) !== JSON.stringify(summary(after))) {
        await recordChanges(client, s.organisationId, workItemId, s.userId, [
          { change: 'time', from: summary(entry), to: summary(after) },
        ]);
      }
      return after;
    });
  }

  remove(s: ActiveSession, access: Access, ticket: string, entryId: string): Promise<void> {
    return this.run(s, async (client) => {
      const { workItemId, entry } = await this.editable(client, s, access, ticket, entryId);
      await this.refuseIfClosed(client, entry.id);
      await client.query('DELETE FROM time_entries WHERE id = $1', [entry.id]);
      await recordChanges(client, s.organisationId, workItemId, s.userId, [
        { change: 'time', from: summary(entry), to: null },
      ]);
    });
  }
}
