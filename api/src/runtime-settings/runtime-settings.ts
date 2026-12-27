import { Global, Inject, Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { decryptSecret } from '../auth/mfa';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';

/** The Microsoft 365 app settings in use (see `microsoftFor`), and where they came from. */
export type MicrosoftSettings = NonNullable<AppConfig['microsoft']>;
export interface ResolvedMicrosoft extends MicrosoftSettings {
  /** "Sign in with Microsoft" is offered. */
  signInEnabled: boolean;
  /** 'app': entered in the setup wizard. 'server': the MS_* values in the settings file. */
  source: 'app' | 'server';
}

/** The Google Workspace mail app and the mailbox sign-in, as saved by the admin (never sent to the web). */
export interface ResolvedGoogle {
  clientId: string;
  clientSecret: string;
  /** Null until the support mailbox has been connected. */
  refreshToken: string | null;
  connectedAddress: string | null;
}

export type MailProvider = 'microsoft' | 'google';

export interface ResolvedSite {
  desk: string;
  portal: string;
  kb: string;
}

const TTL_MS = 15_000;

/**
 * The settings that the setup wizard can change while the system runs: the Microsoft 365
 * app details and the site addresses. Values entered in the app win; the server's settings
 * file (.env) is the fallback, so an install that was set up the old way keeps working.
 * Other processes (the worker) pick up a change within seconds, so nothing needs a restart.
 */
export class RuntimeSettings {
  private microsoftCache: { at: number; value: ResolvedMicrosoft | null } | null = null;
  private siteCache: { at: number; value: ResolvedSite } | null = null;
  private googleCache: { at: number; value: ResolvedGoogle | null } | null = null;
  private providerCache: { at: number; value: MailProvider } | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly config: AppConfig,
  ) {}

  /** Forget what was read, so the next call asks the database (called after a change). */
  invalidate(): void {
    this.microsoftCache = null;
    this.siteCache = null;
    this.googleCache = null;
    this.providerCache = null;
  }

  private async organisationId(): Promise<string | null> {
    const { rows } = await this.pool.query<{ id: string | null }>(
      'SELECT app_default_organisation_id() AS id',
    );
    return rows[0]?.id ?? null;
  }

  /** The Microsoft 365 app to use, or null when it is not set up. */
  async microsoft(): Promise<ResolvedMicrosoft | null> {
    const cached = this.microsoftCache;
    if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
    let value: ResolvedMicrosoft | null = this.config.microsoft
      ? { ...this.config.microsoft, signInEnabled: true, source: 'server' }
      : null;
    try {
      const organisationId = await this.organisationId();
      if (organisationId) {
        const row = await withOrganisation(this.pool, organisationId, async (client) => {
          const { rows } = await client.query<{
            tenant_id: string;
            client_id: string;
            client_secret_enc: string;
            sign_in_enabled: boolean;
          }>(
            'SELECT tenant_id, client_id, client_secret_enc, sign_in_enabled FROM microsoft_settings',
          );
          return rows[0] ?? null;
        });
        if (row) {
          value = {
            tenantId: row.tenant_id,
            clientId: row.client_id,
            clientSecret: decryptSecret(row.client_secret_enc, this.config.mfaEncryptionKey),
            mailFrom: this.config.microsoft?.mailFrom ?? null,
            signInEnabled: row.sign_in_enabled,
            source: 'app',
          };
        }
      }
    } catch (error) {
      // Database trouble or an unreadable secret: keep what we had, or the server's own values.
      console.warn(`Microsoft 365 settings could not be read: ${(error as Error).name}`);
      if (cached) return cached.value;
    }
    this.microsoftCache = { at: Date.now(), value };
    return value;
  }

  /** The Google Workspace mail app, or null when it is not set up. */
  async google(): Promise<ResolvedGoogle | null> {
    const cached = this.googleCache;
    if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
    let value: ResolvedGoogle | null = null;
    try {
      const organisationId = await this.organisationId();
      if (organisationId) {
        const row = await withOrganisation(this.pool, organisationId, async (client) => {
          const { rows } = await client.query<{
            client_id: string;
            client_secret_enc: string;
            refresh_token_enc: string | null;
            connected_address: string | null;
          }>(
            'SELECT client_id, client_secret_enc, refresh_token_enc, connected_address FROM google_settings',
          );
          return rows[0] ?? null;
        });
        if (row) {
          const key = this.config.mfaEncryptionKey;
          value = {
            clientId: row.client_id,
            clientSecret: decryptSecret(row.client_secret_enc, key),
            refreshToken: row.refresh_token_enc ? decryptSecret(row.refresh_token_enc, key) : null,
            connectedAddress: row.connected_address,
          };
        }
      }
    } catch (error) {
      console.warn(`Google Workspace settings could not be read: ${(error as Error).name}`);
      if (cached) return cached.value;
    }
    this.googleCache = { at: Date.now(), value };
    return value;
  }

  /** Which mailbox type is in use (Admin, SSO Provider); Microsoft 365 until someone chooses. */
  async mailProvider(): Promise<MailProvider> {
    const cached = this.providerCache;
    if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
    let value: MailProvider = 'microsoft';
    try {
      const organisationId = await this.organisationId();
      if (organisationId) {
        const provider = await withOrganisation(this.pool, organisationId, async (client) => {
          const { rows } = await client.query<{ provider: string }>(
            'SELECT provider FROM mail_settings',
          );
          return rows[0]?.provider;
        });
        if (provider === 'google') value = 'google';
      }
    } catch (error) {
      console.warn(`The mail provider could not be read: ${(error as Error).name}`);
      if (cached) return cached.value;
    }
    this.providerCache = { at: Date.now(), value };
    return value;
  }

  /** The three addresses in use. */
  async site(): Promise<ResolvedSite> {
    const cached = this.siteCache;
    if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
    let value: ResolvedSite = { ...this.config.hosts };
    try {
      const organisationId = await this.organisationId();
      if (organisationId) {
        const row = await withOrganisation(this.pool, organisationId, async (client) => {
          // Only addresses the web server has accepted count: saved but unapplied ones must
          // not change sign-in links or emails before anything serves them.
          const { rows } = await client.query<{
            applied_desk_host: string | null;
            applied_portal_host: string | null;
            applied_kb_host: string | null;
          }>('SELECT applied_desk_host, applied_portal_host, applied_kb_host FROM site_settings');
          return rows[0] ?? null;
        });
        if (row?.applied_desk_host && row.applied_portal_host && row.applied_kb_host) {
          value = {
            desk: row.applied_desk_host,
            portal: row.applied_portal_host,
            kb: row.applied_kb_host,
          };
        }
      }
    } catch (error) {
      console.warn(`Site settings could not be read: ${(error as Error).name}`);
      if (cached) return cached.value;
    }
    this.siteCache = { at: Date.now(), value };
    return value;
  }
}

export const RUNTIME_SETTINGS = Symbol('RUNTIME_SETTINGS');

@Global()
@Module({
  providers: [
    {
      provide: RUNTIME_SETTINGS,
      inject: [DB_POOL, APP_CONFIG],
      useFactory: (pool: Pool, config: AppConfig) => new RuntimeSettings(pool, config),
    },
  ],
  exports: [RUNTIME_SETTINGS],
})
export class RuntimeSettingsModule {}

export const InjectRuntimeSettings = () => Inject(RUNTIME_SETTINGS);
