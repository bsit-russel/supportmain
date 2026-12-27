import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { AgreementType, AgreementView } from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { actorOf, recordAudit } from '../audit/audit';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { agreementOf, blockLedger, blockStatusOf } from './blocks';
import { loadTimeConfig } from './config';
import { changeCompanyRate, companyRates, listChanges, removeCompanyRate } from './rate-changes';

/**
 * Customer agreements, hourly rates and blocks of hours. Rates are
 * finance information, so every call needs customers.manage (set by the controller).
 */
@Injectable()
export class AgreementsService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  private async company(client: PoolClient, id: string): Promise<void> {
    const { rows } = await client.query('SELECT 1 FROM companies WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('No such customer.');
  }

  private async view(client: PoolClient, companyId: string): Promise<AgreementView> {
    const config = await loadTimeConfig(client);
    const a = await agreementOf(client, companyId);
    const ledger = (await blockLedger(client, config, companyId)).companies.get(companyId);
    // Without a block-hours agreement there is no ledger: list the blocks as plain purchases.
    const { rows } = ledger
      ? { rows: [] }
      : await client.query<{ id: string; minutes: number; purchased_on: string }>(
          `SELECT id, minutes, to_char(purchased_on, 'YYYY-MM-DD') AS purchased_on
           FROM company_blocks WHERE company_id = $1`,
          [companyId],
        );
    const { rows: notes } = await client.query<{ id: string; note: string | null }>(
      'SELECT id, note FROM company_blocks WHERE company_id = $1',
      [companyId],
    );
    const note = new Map(notes.map((n) => [n.id, n.note]));
    const blocks = ledger
      ? ledger.blocks.map((b) => ({ ...b, leftMinutes: b.left }))
      : rows.map((r) => ({
          id: r.id,
          minutes: r.minutes,
          purchasedOn: r.purchased_on,
          expiresOn: null,
          leftMinutes: r.minutes,
          expired: false,
          automatic: false,
        }));
    return {
      type: a.type,
      hourlyRateCents: a.hourlyRateCents,
      rateChanges: listChanges(await companyRates(client, companyId), (r) => r.hourlyRateCents).map(
        (c) => ({ from: c.from, hourlyRateCents: c.value, previous: c.previous }),
      ),
      blockValidityMonths: a.blockValidityMonths,
      monthlyMinutes: a.monthlyMinutes,
      monthlyFrom: a.monthlyFrom,
      blocks: blocks
        .map((b) => ({
          id: b.id,
          minutes: b.minutes,
          purchasedOn: b.purchasedOn,
          note: note.get(b.id) ?? null,
          expiresOn: b.expiresOn,
          leftMinutes: b.leftMinutes,
          expired: b.expired,
          automatic: 'automatic' in b ? b.automatic : false,
        }))
        .sort((x, y) => y.purchasedOn.localeCompare(x.purchasedOn)),
      expiredMinutes: ledger?.expired ?? 0,
      purchasedMinutes: ledger?.purchased ?? 0,
      usedMinutes: ledger ? ledger.purchased - ledger.left : 0,
      leftMinutes: ledger?.left ?? 0,
      status: blockStatusOf(ledger, config.raw.blockWarnPercent),
    };
  }

  get(s: ActiveSession, companyId: string): Promise<AgreementView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      return this.view(client, companyId);
    });
  }

  save(
    s: ActiveSession,
    companyId: string,
    body: {
      type: AgreementType;
      hourlyRateCents?: number | null;
      blockValidityMonths: number | null;
      monthlyMinutes: number | null;
      monthlyFrom: string | null;
      rateFrom?: string;
    },
  ): Promise<AgreementView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      const before = await agreementOf(client, companyId);
      const rate =
        body.hourlyRateCents === undefined ? before.hourlyRateCents : body.hourlyRateCents;
      await client.query(
        `INSERT INTO company_agreements (organisation_id, company_id, type, hourly_rate_cents,
                                         block_validity_months, monthly_minutes, monthly_from)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (organisation_id, company_id)
         DO UPDATE SET type = $3,
                       hourly_rate_cents = CASE WHEN $8::boolean THEN $4
                                                ELSE company_agreements.hourly_rate_cents END,
                       block_validity_months = $5,
                       monthly_minutes = $6, monthly_from = $7, updated_at = now()`,
        [
          s.organisationId,
          companyId,
          body.type,
          rate,
          body.blockValidityMonths,
          body.monthlyMinutes,
          body.monthlyFrom,
          body.hourlyRateCents !== undefined,
        ],
      );
      if (body.hourlyRateCents !== undefined) {
        await changeCompanyRate(
          client,
          s.organisationId,
          companyId,
          before.hourlyRateCents,
          body.hourlyRateCents,
          body.rateFrom ?? null,
        );
      }
      await recordAudit(client, s.organisationId, {
        action: 'agreement.changed',
        ...actorOf(s),
        details: {
          companyId,
          from: {
            type: before.type,
            hourlyRateCents: before.hourlyRateCents,
            blockValidityMonths: before.blockValidityMonths,
            monthlyMinutes: before.monthlyMinutes,
            monthlyFrom: before.monthlyFrom,
          },
          to: body,
        },
      });
      return this.view(client, companyId);
    });
  }

  removeRate(s: ActiveSession, companyId: string, date: string): Promise<AgreementView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      if (!(await removeCompanyRate(client, companyId, date))) {
        throw new NotFoundException('No such change.');
      }
      await recordAudit(client, s.organisationId, {
        action: 'agreement.changed',
        ...actorOf(s),
        details: { companyId, removedRateFrom: date },
      });
      return this.view(client, companyId);
    });
  }

  addBlock(
    s: ActiveSession,
    companyId: string,
    body: { minutes: number; purchasedOn: string; note: string | null },
  ): Promise<AgreementView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      await client.query(
        `INSERT INTO company_blocks (organisation_id, company_id, minutes, purchased_on, note)
         VALUES ($1, $2, $3, $4, $5)`,
        [s.organisationId, companyId, body.minutes, body.purchasedOn, body.note],
      );
      await recordAudit(client, s.organisationId, {
        action: 'agreement.block_added',
        ...actorOf(s),
        details: { companyId, minutes: body.minutes, purchasedOn: body.purchasedOn },
      });
      return this.view(client, companyId);
    });
  }

  removeBlock(s: ActiveSession, companyId: string, blockId: string): Promise<AgreementView> {
    return withOrganisation(this.pool, s.organisationId, async (client) => {
      await this.company(client, companyId);
      const { rows } = await client.query<{ minutes: number }>(
        'DELETE FROM company_blocks WHERE id = $1 AND company_id = $2 RETURNING minutes',
        [blockId, companyId],
      );
      if (!rows[0]) throw new NotFoundException('No such block.');
      await recordAudit(client, s.organisationId, {
        action: 'agreement.block_removed',
        ...actorOf(s),
        details: { companyId, minutes: rows[0].minutes },
      });
      return this.view(client, companyId);
    });
  }
}
