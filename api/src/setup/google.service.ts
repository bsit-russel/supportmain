import { createHash, randomBytes } from 'node:crypto';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type {
  MailProviderId,
  UpdateWizardGoogleRequest,
  WizardCheckResult,
  WizardView,
} from '@supportmain/shared';
import type { Pool } from 'pg';
import { actorOf, recordAudit } from '../audit/audit';
import { decryptSecret, encryptSecret } from '../auth/mfa';
import type { ActiveSession } from '../auth/sessions';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import {
  authorizationUrl,
  exchangeCode,
  GOOGLE_ENDPOINTS_TOKEN,
  GoogleClient,
  type GoogleEndpoints,
} from '../mail/google-client';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';
import { WizardService } from './wizard.service';

/** A connect attempt is good for this long. */
const ATTEMPT_MINUTES = 10;
const CLIENT_ID = /^[A-Za-z0-9._~-]{10,200}$/;

/**
 * Google Workspace mail (Admin, SSO Provider): the Google Cloud app, signing in as the support
 * mailbox, and choosing which mailbox type is in use. Signing in as the mailbox (OAuth) gives
 * a token that reaches only that mailbox; domain-wide delegation was ruled out because it
 * cannot be limited to one mailbox.
 */
@Injectable()
export class GoogleSetupService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RUNTIME_SETTINGS) private readonly runtime: RuntimeSettings,
    @Inject(GOOGLE_ENDPOINTS_TOKEN) private readonly endpoints: GoogleEndpoints,
    private readonly wizard: WizardService,
  ) {}

  private async redirectUri(): Promise<string> {
    return `https://${(await this.runtime.site()).desk}/api/google-mail/callback`;
  }

  /** Chooses the mailbox type in use (one at a time). */
  async setProvider(s: ActiveSession, provider: MailProviderId): Promise<WizardView> {
    if (provider !== 'microsoft' && provider !== 'google') {
      throw new BadRequestException('That mail provider is not valid.');
    }
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `INSERT INTO mail_settings (organisation_id, provider) VALUES ($1, $2)
         ON CONFLICT (organisation_id) DO UPDATE SET provider = $2, updated_at = now()`,
        [s.organisationId, provider],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.mail_provider_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: { provider },
      });
    });
    this.runtime.invalidate();
    return this.wizard.view(s);
  }

  async save(s: ActiveSession, input: UpdateWizardGoogleRequest): Promise<WizardView> {
    const clientId = input.clientId.trim();
    if (!CLIENT_ID.test(clientId)) {
      throw new BadRequestException(
        'The Client ID is a long code ending in .apps.googleusercontent.com.',
      );
    }
    const secret = input.clientSecret?.trim() || null;
    if (secret && (secret.length < 8 || secret.length > 400)) {
      throw new BadRequestException('That does not look like a client secret.');
    }
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      const existing = await client.query<{ client_id: string; client_secret_enc: string }>(
        'SELECT client_id, client_secret_enc FROM google_settings',
      );
      const old = existing.rows[0];
      if (!old && !secret) {
        throw new BadRequestException('Paste the client secret (shown when the client was made).');
      }
      const changedApp = old !== undefined && old.client_id !== clientId;
      if (changedApp && !secret) {
        throw new BadRequestException(
          'You changed the Client ID, so paste that client’s secret too.',
        );
      }
      const enc = secret
        ? encryptSecret(secret, this.config.mfaEncryptionKey)
        : old!.client_secret_enc;
      // A different Google app means the old mailbox sign-in no longer belongs to it.
      await client.query(
        `INSERT INTO google_settings (organisation_id, client_id, client_secret_enc)
         VALUES ($1, $2, $3)
         ON CONFLICT (organisation_id) DO UPDATE SET
           client_id = $2, client_secret_enc = $3, updated_at = now(),
           refresh_token_enc = CASE WHEN $4::boolean THEN NULL ELSE google_settings.refresh_token_enc END,
           connected_address = CASE WHEN $4::boolean THEN NULL ELSE google_settings.connected_address END,
           connected_at = CASE WHEN $4::boolean THEN NULL ELSE google_settings.connected_at END`,
        [s.organisationId, clientId, enc, changedApp],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.google_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        // Never the secret.
        details: { clientId, secretChanged: secret !== null },
      });
    });
    this.runtime.invalidate();
    return this.wizard.view(s);
  }

  /** The Google sign-in address to send the admin to, as the support mailbox. */
  async connectUrl(s: ActiveSession): Promise<{ url: string }> {
    const google = await this.runtime.google();
    if (!google) throw new BadRequestException('Save the Google app details first.');
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const mailbox = await withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `UPDATE google_settings SET pending_state = $1, pending_verifier_enc = $2, pending_at = now()`,
        [state, encryptSecret(verifier, this.config.mfaEncryptionKey)],
      );
      const { rows } = await client.query<{ mailbox_address: string | null }>(
        'SELECT mailbox_address FROM mail_settings',
      );
      return rows[0]?.mailbox_address ?? null;
    });
    return {
      url: authorizationUrl(this.endpoints, {
        clientId: google.clientId,
        redirectUri: await this.redirectUri(),
        state,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
        loginHint: mailbox,
      }),
    };
  }

  /**
   * Finishes connecting when Google sends the browser back. The state must match the attempt
   * this organisation started in the last few minutes; the attempt is used up either way.
   * Returns where to send the browser.
   */
  async callback(
    s: ActiveSession,
    query: { code?: string; state?: string; error?: string },
  ): Promise<string> {
    const back = (outcome: string) => `/settings/admin?tab=sso&google=${outcome}`;
    // The attempt is read under a lock, so two callbacks cannot both use it. It is used up
    // by the right state, or when it has expired; a wrong state does not cancel the real one.
    const row = await withOrganisation(this.pool, s.organisationId, async (client) => {
      const { rows } = await client.query<{
        pending_state: string | null;
        pending_verifier_enc: string | null;
        pending_at: Date | null;
      }>('SELECT pending_state, pending_verifier_enc, pending_at FROM google_settings FOR UPDATE');
      const found = rows[0] ?? null;
      const stale =
        found?.pending_at == null ||
        Date.now() - found.pending_at.getTime() >= ATTEMPT_MINUTES * 60_000;
      const matches =
        found?.pending_state != null &&
        query.state !== undefined &&
        createHash('sha256')
          .update(found.pending_state)
          .digest()
          .equals(createHash('sha256').update(query.state).digest());
      if (found && (stale || matches)) {
        await client.query(
          'UPDATE google_settings SET pending_state = NULL, pending_verifier_enc = NULL, pending_at = NULL',
        );
      }
      return found && matches && !stale ? found : null;
    });
    if (!row?.pending_state || !row.pending_verifier_enc) return back('expired');
    if (query.error || !query.code) return back('denied');
    const google = await this.runtime.google();
    if (!google) return back('failed');
    try {
      const token = await exchangeCode(this.endpoints, {
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        code: query.code,
        verifier: decryptSecret(row.pending_verifier_enc, this.config.mfaEncryptionKey),
        redirectUri: await this.redirectUri(),
      });
      // Which mailbox signed in: the token only ever reaches that one.
      const profile = await new GoogleClient(
        {
          clientId: google.clientId,
          clientSecret: google.clientSecret,
          refreshToken: token.refreshToken,
        },
        this.endpoints,
      ).json<{ emailAddress?: string }>('GET', '/users/me/profile');
      const address = profile.emailAddress?.toLowerCase() ?? null;
      // The token reaches whichever mailbox signed in, so it must be the support mailbox.
      const expected = await withOrganisation(this.pool, s.organisationId, async (client) => {
        const { rows } = await client.query<{ mailbox_address: string | null }>(
          'SELECT mailbox_address FROM mail_settings',
        );
        return rows[0]?.mailbox_address?.toLowerCase() ?? null;
      });
      if (expected && address !== expected) return back('wrong_account');
      await withOrganisation(this.pool, s.organisationId, async (client) => {
        await client.query(
          `UPDATE google_settings SET refresh_token_enc = $1, connected_address = $2,
                  connected_at = now(), updated_at = now()`,
          [encryptSecret(token.refreshToken, this.config.mfaEncryptionKey), address],
        );
        await recordAudit(client, s.organisationId, {
          action: 'setup.google_connected',
          ...actorOf(s),
          targetType: 'organisation',
          targetId: s.organisationId,
          // The mailbox address only, never a token.
          details: { address },
        });
      });
      this.runtime.invalidate();
      return back('connected');
    } catch {
      return back('failed');
    }
  }

  async disconnect(s: ActiveSession): Promise<WizardView> {
    await withOrganisation(this.pool, s.organisationId, async (client) => {
      await client.query(
        `UPDATE google_settings SET refresh_token_enc = NULL, connected_address = NULL,
                connected_at = NULL, updated_at = now()`,
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.google_disconnected',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
      });
    });
    this.runtime.invalidate();
    return this.wizard.view(s);
  }

  /** Asks Google whether the saved sign-in still works (before any ticket mail is involved). */
  async test(): Promise<WizardCheckResult> {
    this.runtime.invalidate();
    const google = await this.runtime.google();
    if (!google) return { ok: false, message: 'Save the Google app details first.' };
    if (!google.refreshToken) {
      return { ok: false, message: 'Click Connect and sign in as the support mailbox first.' };
    }
    try {
      const profile = await new GoogleClient(
        {
          clientId: google.clientId,
          clientSecret: google.clientSecret,
          refreshToken: google.refreshToken,
        },
        this.endpoints,
      ).json<{ emailAddress?: string }>('GET', '/users/me/profile');
      return {
        ok: true,
        message: `Google accepted the sign-in. Connected as ${profile.emailAddress ?? 'the support mailbox'}.`,
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
