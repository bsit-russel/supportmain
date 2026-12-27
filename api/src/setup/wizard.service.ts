import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promises as dns } from 'node:dns';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type {
  DnsProvider,
  TlsMode,
  UpdateWizardMicrosoftRequest,
  UpdateWizardSiteRequest,
  WizardCheckResult,
  WizardHostCheck,
  WizardStepId,
  WizardStepState,
  WizardView,
} from '@supportmain/shared';
import type { Pool, PoolClient } from 'pg';
import { actorOf, recordAudit } from '../audit/audit';
import { decryptSecret, encryptSecret } from '../auth/mfa';
import type { ActiveSession } from '../auth/sessions';
import type { AppConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { GraphToken } from '../mail/graph-client';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';
import { applyCaddyfile, buildCaddyfile, DNS_PROVIDERS, isDnsToken, isHostName } from './caddy';
import { CertificateError, checkCertificate } from './certificate';

export const WIZARD_STEPS: readonly WizardStepId[] = ['site', 'mail', 'signin'];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TLS_MODES: readonly TlsMode[] = ['internal', 'acme', 'dns', 'custom'];

interface SiteRow {
  desk_host: string;
  portal_host: string;
  kb_host: string;
  tls_mode: TlsMode;
  dns_provider: DnsProvider | null;
  dns_token_enc: string | null;
  cert_pem: string | null;
  cert_key_enc: string | null;
  applied_desk_host: string | null;
  applied_portal_host: string | null;
  applied_kb_host: string | null;
  applied_at: Date | null;
  last_error: string | null;
  updated_at: Date;
}

/** The first-run setup wizard: site address and certificates, Microsoft 365, and progress. */
@Injectable()
export class WizardService implements OnApplicationBootstrap {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RUNTIME_SETTINGS) private readonly runtime: RuntimeSettings,
  ) {}

  /**
   * Keeps the file the web server starts from (written when settings were applied) in the
   * current format, so a later release can change how it is built without the next restart
   * using an outdated copy. Nothing is sent to the web server here.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const { rows } = await this.pool.query<{ id: string | null }>(
        'SELECT app_default_organisation_id() AS id',
      );
      const organisationId = rows[0]?.id;
      if (!organisationId) return;
      const row = await withOrganisation(this.pool, organisationId, (client) =>
        this.siteRow(client),
      );
      if (!row?.applied_at) return;
      const caddyfile = buildCaddyfile({
        desk: row.applied_desk_host ?? row.desk_host,
        portal: row.applied_portal_host ?? row.portal_host,
        kb: row.applied_kb_host ?? row.kb_host,
        tlsMode: row.tls_mode,
        dnsProvider: row.dns_provider,
        dnsToken:
          row.tls_mode === 'dns' && row.dns_token_enc
            ? decryptSecret(row.dns_token_enc, this.config.mfaEncryptionKey)
            : null,
        certFile: `${this.config.proxy.proxyDir}/site.crt`,
        keyFile: `${this.config.proxy.proxyDir}/site.key`,
      });
      await mkdir(this.config.proxy.certsDir, { recursive: true });
      await writeFile(join(this.config.proxy.certsDir, 'Caddyfile'), caddyfile, { mode: 0o600 });
    } catch (error) {
      new Logger('Setup').warn(
        `Could not refresh the web server's start-up file: ${String(error)}`,
      );
    }
  }

  private run<T>(s: ActiveSession, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withOrganisation(this.pool, s.organisationId, work);
  }

  private async siteRow(client: PoolClient): Promise<SiteRow | null> {
    const { rows } = await client.query<SiteRow>('SELECT * FROM site_settings');
    return rows[0] ?? null;
  }

  async view(s: ActiveSession): Promise<WizardView> {
    const microsoft = await this.runtime.microsoft();
    const google = await this.runtime.google();
    const provider = await this.runtime.mailProvider();
    const stored = await this.run(s, async (client) => {
      const wizard = await client.query<{
        steps: Record<string, string>;
        dismissed_at: Date | null;
      }>('SELECT steps, dismissed_at FROM setup_wizard');
      const site = await this.siteRow(client);
      const ms = await client.query<{ tenant_id: string; client_id: string }>(
        'SELECT tenant_id, client_id FROM microsoft_settings',
      );
      const mail = await client.query<{ enabled: boolean; mailbox_address: string | null }>(
        'SELECT enabled, mailbox_address FROM mail_settings',
      );
      const connected = await client.query<{ connected_at: Date | null }>(
        'SELECT connected_at FROM google_settings',
      );
      return {
        wizard: wizard.rows[0],
        site,
        ms: ms.rows[0],
        mail: mail.rows[0],
        googleConnectedAt: connected.rows[0]?.connected_at ?? null,
      };
    });
    const saved = stored.wizard?.steps ?? {};
    const steps = Object.fromEntries(
      WIZARD_STEPS.map((id) => {
        const value = saved[id];
        return [id, value === 'done' || value === 'skipped' ? value : 'open'];
      }),
    ) as Record<WizardStepId, WizardStepState>;
    const dismissed = stored.wizard?.dismissed_at != null;
    const site = stored.site;
    const hosts = site
      ? { desk: site.desk_host, portal: site.portal_host, kb: site.kb_host }
      : this.config.hosts;
    let certificate: WizardView['site']['certificate'] = null;
    if (site?.cert_pem) {
      try {
        const info = checkCertificate(
          site.cert_pem,
          decryptSecret(site.cert_key_enc!, this.config.mfaEncryptionKey),
          [],
        );
        certificate = info;
      } catch {
        certificate = null; // Expired or unreadable now; the apply step says so.
      }
    }
    return {
      steps,
      provider,
      google: {
        clientId: google?.clientId ?? '',
        hasSecret: google !== null,
        connectedAddress: google?.refreshToken ? google.connectedAddress : null,
        connectedAt: google?.refreshToken
          ? (stored.googleConnectedAt?.toISOString() ?? null)
          : null,
        // The address in use (applied), which is the one Google will be sent.
        redirectUri: `https://${(await this.runtime.site()).desk}/api/google-mail/callback`,
      },
      dismissed,
      complete: WIZARD_STEPS.every((id) => steps[id] !== 'open'),
      needsAttention: !dismissed && WIZARD_STEPS.some((id) => steps[id] === 'open'),
      site: {
        deskHost: hosts.desk,
        portalHost: hosts.portal,
        kbHost: hosts.kb,
        tlsMode: site?.tls_mode ?? 'internal',
        dnsProvider: site?.dns_provider ?? null,
        hasDnsToken: Boolean(site?.dns_token_enc),
        certificate,
        canApply: this.config.proxy.adminSocket !== null,
        appliedAt: site?.applied_at?.toISOString() ?? null,
        lastError: site?.last_error ?? null,
        pendingApply: Boolean(site && (!site.applied_at || site.updated_at > site.applied_at)),
      },
      microsoft: {
        tenantId: microsoft?.tenantId ?? '',
        clientId: microsoft?.clientId ?? '',
        hasSecret: microsoft !== null,
        signInEnabled: microsoft?.signInEnabled ?? false,
        source: microsoft?.source ?? 'none',
        redirectUri: `https://${hosts.desk}/api/auth/microsoft/callback`,
      },
      mail: {
        enabled: stored.mail?.enabled ?? false,
        mailboxAddress: stored.mail?.mailbox_address ?? null,
      },
    };
  }

  async setStep(s: ActiveSession, step: WizardStepId, state: WizardStepState): Promise<WizardView> {
    if (!WIZARD_STEPS.includes(step) || !['open', 'done', 'skipped'].includes(state)) {
      throw new BadRequestException('That setup step is not valid.');
    }
    await this.run(s, async (client) => {
      await client.query(
        `INSERT INTO setup_wizard (organisation_id, steps) VALUES ($1, jsonb_build_object($2::text, $3::text))
         ON CONFLICT (organisation_id) DO UPDATE
           SET steps = setup_wizard.steps || jsonb_build_object($2::text, $3::text), updated_at = now()`,
        [s.organisationId, step, state],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.step_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: { step, state },
      });
    });
    return this.view(s);
  }

  async dismiss(s: ActiveSession, dismissed: boolean): Promise<WizardView> {
    await this.run(s, async (client) => {
      await client.query(
        `INSERT INTO setup_wizard (organisation_id, dismissed_at)
         VALUES ($1, CASE WHEN $2::boolean THEN now() END)
         ON CONFLICT (organisation_id) DO UPDATE
           SET dismissed_at = CASE WHEN $2::boolean THEN now() END, updated_at = now()`,
        [s.organisationId, dismissed],
      );
    });
    return this.view(s);
  }

  // --- Site address and certificates ---

  async saveSite(s: ActiveSession, input: UpdateWizardSiteRequest): Promise<WizardView> {
    const hosts = [input.deskHost, input.portalHost, input.kbHost].map((h) =>
      h.trim().toLowerCase(),
    );
    for (const host of hosts) {
      if (!isHostName(host)) {
        throw new BadRequestException(
          `"${host}" is not a valid address. Use a full name such as desk.example.com, without https:// or a path.`,
        );
      }
    }
    if (new Set(hosts).size !== 3) {
      throw new BadRequestException(
        'The desk, portal and knowledge base need three different addresses.',
      );
    }
    if (!TLS_MODES.includes(input.tlsMode))
      throw new BadRequestException('Choose how certificates are made.');
    const provider = input.tlsMode === 'dns' ? (input.dnsProvider ?? null) : null;
    if (input.tlsMode === 'dns' && (!provider || !DNS_PROVIDERS.includes(provider))) {
      throw new BadRequestException('Choose a DNS provider for the DNS challenge.');
    }
    const token = input.dnsToken?.trim() || null;
    if (token && !isDnsToken(provider ?? 'cloudflare', token)) {
      throw new BadRequestException('That does not look like a valid DNS API token.');
    }
    await this.run(s, async (client) => {
      const existing = await this.siteRow(client);
      if (input.tlsMode === 'dns' && !token && !existing?.dns_token_enc) {
        throw new BadRequestException('Paste the DNS API token for the DNS challenge.');
      }
      if (input.tlsMode === 'custom' && !existing?.cert_pem) {
        throw new BadRequestException('Upload your certificate and key first.');
      }
      if (input.tlsMode === 'custom' && existing?.cert_pem) {
        this.verifyStoredCertificate(existing, hosts);
      }
      const tokenEnc =
        input.tlsMode !== 'dns'
          ? null
          : token
            ? encryptSecret(token, this.config.mfaEncryptionKey)
            : (existing?.dns_token_enc ?? null);
      await client.query(
        `INSERT INTO site_settings (organisation_id, desk_host, portal_host, kb_host, tls_mode, dns_provider, dns_token_enc)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (organisation_id) DO UPDATE SET
           desk_host = $2, portal_host = $3, kb_host = $4, tls_mode = $5,
           dns_provider = $6, dns_token_enc = $7, updated_at = now()`,
        [s.organisationId, hosts[0], hosts[1], hosts[2], input.tlsMode, provider, tokenEnc],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.site_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: {
          desk: hosts[0],
          portal: hosts[1],
          kb: hosts[2],
          tlsMode: input.tlsMode,
          provider,
        },
      });
    });
    this.runtime.invalidate();
    return this.view(s);
  }

  private verifyStoredCertificate(row: SiteRow, hosts: string[]): void {
    try {
      checkCertificate(
        row.cert_pem!,
        decryptSecret(row.cert_key_enc!, this.config.mfaEncryptionKey),
        hosts,
      );
    } catch (error) {
      if (error instanceof CertificateError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  async uploadCertificate(s: ActiveSession, certPem: string, keyPem: string): Promise<WizardView> {
    await this.run(s, async (client) => {
      const existing = await this.siteRow(client);
      const hosts = existing
        ? [existing.desk_host, existing.portal_host, existing.kb_host]
        : [this.config.hosts.desk, this.config.hosts.portal, this.config.hosts.kb];
      if (/PRIVATE KEY/.test(certPem)) {
        throw new BadRequestException(
          'The certificate box also contains a private key. Paste only the certificate (and any intermediate certificates) there, and the key in its own box.',
        );
      }
      const chain = (
        certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
      ).join('\n');
      let info;
      try {
        info = checkCertificate(chain, keyPem, hosts);
      } catch (error) {
        if (error instanceof CertificateError) throw new BadRequestException(error.message);
        throw error;
      }
      const keyEnc = encryptSecret(keyPem, this.config.mfaEncryptionKey);
      await client.query(
        `INSERT INTO site_settings (organisation_id, desk_host, portal_host, kb_host, cert_pem, cert_key_enc)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (organisation_id) DO UPDATE SET cert_pem = $5, cert_key_enc = $6, updated_at = now()`,
        [s.organisationId, hosts[0], hosts[1], hosts[2], chain, keyEnc],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.certificate_uploaded',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: { subject: info.subject, validTo: info.validTo },
      });
    });
    return this.view(s);
  }

  /** Looks the three names up in DNS, so a wrong or missing record shows before applying. */
  async checkHosts(s: ActiveSession): Promise<WizardHostCheck[]> {
    const view = await this.view(s);
    const names = [view.site.deskHost, view.site.portalHost, view.site.kbHost];
    return Promise.all(
      names.map(async (host): Promise<WizardHostCheck> => {
        try {
          const [v4, v6] = await Promise.all([
            dns.resolve4(host).catch(() => [] as string[]),
            dns.resolve6(host).catch(() => [] as string[]),
          ]);
          const addresses = [...v4, ...v6];
          return addresses.length > 0
            ? { host, addresses, ok: true, message: `Points to ${addresses.join(', ')}.` }
            : {
                host,
                addresses,
                ok: false,
                message:
                  'No DNS record found. Add an A record pointing at this server (for a private network, an internal DNS record is fine).',
              };
        } catch {
          return { host, addresses: [], ok: false, message: 'The DNS lookup failed.' };
        }
      }),
    );
  }

  /** Sends the saved site settings to the web server, which keeps its old ones if it refuses. */
  async apply(s: ActiveSession): Promise<WizardCheckResult> {
    const adminSocket = this.config.proxy.adminSocket;
    if (!adminSocket) {
      return {
        ok: false,
        message:
          'This server is not connected to its web server for changes (CADDY_ADMIN_SOCKET). Use the commands shown instead.',
      };
    }
    const row = await this.run(s, (client) => this.siteRow(client));
    if (!row) return { ok: false, message: 'Save the site address first.' };
    let message = 'The web server accepted the new settings.';
    let error: string | null = null;
    let tokenForScrub: string | null = null;
    try {
      let certFile = '';
      let keyFile = '';
      if (row.tls_mode === 'custom') {
        if (!row.cert_pem || !row.cert_key_enc) throw new Error('Upload your certificate first.');
        const key = decryptSecret(row.cert_key_enc, this.config.mfaEncryptionKey);
        this.verifyStoredCertificate(row, [row.desk_host, row.portal_host, row.kb_host]);
        await mkdir(this.config.proxy.certsDir, { recursive: true });
        await writeFile(join(this.config.proxy.certsDir, 'site.crt'), `${row.cert_pem}\n`, {
          mode: 0o644,
        });
        await writeFile(join(this.config.proxy.certsDir, 'site.key'), `${key}\n`, { mode: 0o600 });
        certFile = `${this.config.proxy.proxyDir}/site.crt`;
        keyFile = `${this.config.proxy.proxyDir}/site.key`;
      }
      const dnsToken = row.dns_token_enc
        ? decryptSecret(row.dns_token_enc, this.config.mfaEncryptionKey)
        : null;
      tokenForScrub = dnsToken;
      const caddyfile = buildCaddyfile({
        desk: row.desk_host,
        portal: row.portal_host,
        kb: row.kb_host,
        tlsMode: row.tls_mode,
        dnsProvider: row.dns_provider,
        dnsToken: row.tls_mode === 'dns' ? dnsToken : null,
        certFile,
        keyFile,
      });
      await applyCaddyfile(adminSocket, caddyfile);
      // The web server starts from this file after a restart (see deploy/caddy/entrypoint.sh).
      await mkdir(this.config.proxy.certsDir, { recursive: true });
      await writeFile(join(this.config.proxy.certsDir, 'Caddyfile'), caddyfile, { mode: 0o600 });
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      if (tokenForScrub) error = error.split(tokenForScrub).join('***');
      message = error;
    }
    await this.run(s, async (client) => {
      await client.query(
        `UPDATE site_settings SET
                applied_at = CASE WHEN $1::text IS NULL THEN now() ELSE applied_at END,
                applied_desk_host = CASE WHEN $1::text IS NULL THEN desk_host ELSE applied_desk_host END,
                applied_portal_host = CASE WHEN $1::text IS NULL THEN portal_host ELSE applied_portal_host END,
                applied_kb_host = CASE WHEN $1::text IS NULL THEN kb_host ELSE applied_kb_host END,
                last_error = $1::text`,
        [error],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.site_applied',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        details: { ok: error === null, tlsMode: row.tls_mode },
      });
    });
    this.runtime.invalidate();
    return { ok: error === null, message };
  }

  // --- Microsoft 365 ---

  async saveMicrosoft(s: ActiveSession, input: UpdateWizardMicrosoftRequest): Promise<WizardView> {
    const tenantId = input.tenantId.trim();
    const clientId = input.clientId.trim();
    if (!GUID.test(tenantId)) {
      throw new BadRequestException(
        'The Directory (tenant) ID is a long code like 12345678-1234-1234-1234-123456789abc.',
      );
    }
    if (!GUID.test(clientId)) {
      throw new BadRequestException(
        'The Application (client) ID is a long code like 12345678-1234-1234-1234-123456789abc.',
      );
    }
    const secret = input.clientSecret?.trim() || null;
    if (secret && (secret.length < 8 || secret.length > 400)) {
      throw new BadRequestException('That does not look like a client secret value.');
    }
    await this.run(s, async (client) => {
      const existing = await client.query<{ client_secret_enc: string }>(
        'SELECT client_secret_enc FROM microsoft_settings',
      );
      let enc = existing.rows[0]?.client_secret_enc ?? null;
      if (enc && !secret) {
        const old = await client.query<{ tenant_id: string; client_id: string }>(
          'SELECT tenant_id, client_id FROM microsoft_settings',
        );
        if (old.rows[0]!.tenant_id !== tenantId || old.rows[0]!.client_id !== clientId) {
          throw new BadRequestException(
            'You changed the tenant or application ID, so paste that app’s client secret Value too.',
          );
        }
      }
      if (secret) enc = encryptSecret(secret, this.config.mfaEncryptionKey);
      if (!enc) {
        // First time here: fall back to a secret in the server's settings file, if any.
        if (this.config.microsoft && this.config.microsoft.clientId === clientId) {
          enc = encryptSecret(this.config.microsoft.clientSecret, this.config.mfaEncryptionKey);
        } else {
          throw new BadRequestException(
            'Paste the client secret’s Value (shown only once when it was made).',
          );
        }
      }
      await client.query(
        `INSERT INTO microsoft_settings (organisation_id, tenant_id, client_id, client_secret_enc, sign_in_enabled)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (organisation_id) DO UPDATE SET
           tenant_id = $2, client_id = $3, client_secret_enc = $4, sign_in_enabled = $5, updated_at = now()`,
        [s.organisationId, tenantId, clientId, enc, input.signInEnabled],
      );
      await recordAudit(client, s.organisationId, {
        action: 'setup.microsoft_changed',
        ...actorOf(s),
        targetType: 'organisation',
        targetId: s.organisationId,
        // Never the secret.
        details: {
          tenantId,
          clientId,
          secretChanged: secret !== null,
          signIn: input.signInEnabled,
        },
      });
    });
    this.runtime.invalidate();
    return this.view(s);
  }

  /** Asks Microsoft whether the saved app details work (before any mailbox is involved). */
  async testMicrosoft(): Promise<WizardCheckResult> {
    this.runtime.invalidate();
    const settings = await this.runtime.microsoft();
    if (!settings) return { ok: false, message: 'Save the Microsoft 365 app details first.' };
    try {
      await new GraphToken(settings).get();
      return { ok: true, message: 'Microsoft accepted the app’s tenant ID, client ID and secret.' };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
