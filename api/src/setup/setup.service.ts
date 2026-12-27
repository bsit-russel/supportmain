import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { AuthUser } from '@supportmain/shared';
import type { Pool } from 'pg';
import { recordAudit } from '../audit/audit';
import { hashPassword } from '../auth/passwords';
import { createSession, type SessionMeta } from '../auth/sessions';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { addDefaultTicketTypes } from '../tickets/defaults';

/** After this many wrong setup codes, a new code replaces the old one. */
const MAX_WRONG_CODES = 10;
/** Letters and digits that can't be mistaken for each other. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface SetupInput {
  code: string;
  organisationName: string;
  timeZone: string;
  displayName: string;
  email: string;
  password: string;
}

export type SetupResult =
  | { status: 'ok'; cookie: string; user: AuthUser }
  | { status: 'wrong_code' }
  | { status: 'already_set_up' };

function newCode(): string {
  const bytes = randomBytes(8);
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

const normalise = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function slugFor(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return slug || 'organisation';
}

/**
 * First-run setup: on a brand-new install, creates the organisation and its first global
 * admin. So that nobody else who finds a new install first can take it over, setup needs a
 * one-time code that only the person running the server can see: it is printed in the API's
 * log when the API starts without an organisation.
 */
@Injectable()
export class SetupService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Setup');
  private code: string | null = null;
  private wrongCodes = 0;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (await this.needed()) this.issueCode();
  }

  async needed(): Promise<boolean> {
    const { rows } = await this.pool.query<{ needed: boolean }>(
      'SELECT app_setup_needed() AS needed',
    );
    return rows[0]!.needed;
  }

  /** The current code, for tests. */
  currentCode(): string | null {
    return this.code;
  }

  private issueCode(): void {
    this.code = newCode();
    this.wrongCodes = 0;
    this.logger.warn(
      `SupportMain is not set up yet. Open https://${this.config.hosts.desk} and enter this setup code: ${this.code}`,
    );
  }

  private codeMatches(given: string): boolean {
    if (!this.code) this.issueCode();
    const expected = Buffer.from(normalise(this.code!));
    const actual = Buffer.from(normalise(given));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async complete(input: SetupInput, meta: SessionMeta): Promise<SetupResult> {
    if (!(await this.needed())) return { status: 'already_set_up' };
    if (!this.codeMatches(input.code)) {
      this.wrongCodes += 1;
      if (this.wrongCodes >= MAX_WRONG_CODES) {
        this.logger.warn('Too many wrong setup codes: the old code no longer works.');
        this.issueCode();
      }
      return { status: 'wrong_code' };
    }
    const organisationId = randomUUID();
    const passwordHash = await hashPassword(input.password);
    const result = await withOrganisation(this.pool, organisationId, async (client) => {
      // Only one setup can ever run: the second waits here, then finds an organisation.
      await client.query('SELECT pg_advisory_xact_lock(472002)');
      const { rows } = await client.query<{ needed: boolean }>(
        'SELECT app_setup_needed() AS needed',
      );
      if (!rows[0]!.needed) return null;
      await client.query(
        'INSERT INTO organisations (id, name, slug, time_zone) VALUES ($1, $2, $3, $4)',
        [organisationId, input.organisationName, slugFor(input.organisationName), input.timeZone],
      );
      await addDefaultTicketTypes(client, organisationId);
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (organisation_id, email, display_name, password_hash, status)
         VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
        [organisationId, input.email, input.displayName, passwordHash],
      );
      const userId = user.rows[0]!.id;
      await client.query(
        `INSERT INTO role_grants (organisation_id, user_id, node_id, role)
         VALUES ($1, $2, NULL, 'global_admin')`,
        [organisationId, userId],
      );
      await recordAudit(client, organisationId, {
        action: 'setup.completed',
        actorUserId: userId,
        targetType: 'organisation',
        targetId: organisationId,
        details: { organisationName: input.organisationName, timeZone: input.timeZone },
        meta,
      });
      // MFA comes next: the session is not verified until an authenticator is set up.
      const cookie = await createSession(client, organisationId, userId, this.config.session, meta);
      return { cookie, user: { id: userId, email: input.email, displayName: input.displayName } };
    });
    if (!result) return { status: 'already_set_up' };
    this.code = null;
    this.logger.log('First-run setup is complete.');
    return { status: 'ok', ...result };
  }
}
