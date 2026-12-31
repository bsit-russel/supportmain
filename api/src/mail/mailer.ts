import type { AppConfig } from '../config/config';
import type { MailConnectorFactory } from './connector';
import { GraphToken } from './graph-client';
import { automaticHeaders } from './graph-connector';

export interface EmailMessage {
  /** The mailbox to send as; left out, the server's MAIL_FROM_ADDRESS (if any) is used. */
  from?: string;
  to: string;
  subject: string;
  /** Plain-text body; always sent, for mail apps that don't show HTML. */
  text: string;
  html?: string;
}

/** Sends system email. All mail goes out from the support mailbox. */
export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

export class MailNotConfiguredError extends Error {
  constructor() {
    super(
      'Email cannot be sent: the mail provider (Microsoft 365 or Google Workspace) or the support mailbox address is not set up (see Admin, SSO Provider and Admin, Mail).',
    );
    this.name = 'MailNotConfiguredError';
  }
}

type FetchFn = typeof fetch;

/**
 * Sends mail through Microsoft Graph as the support shared mailbox, using the app's own
 * credentials. Exchange only lets the app send from that one mailbox (docs/entra-setup.md).
 */
export class GraphMailer implements Mailer {
  private readonly token: GraphToken;

  constructor(
    private readonly settings: NonNullable<AppConfig['microsoft']>,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    this.token = new GraphToken(settings, fetchFn);
  }

  private accessToken(): Promise<string> {
    return this.token.get();
  }

  async send(message: EmailMessage): Promise<void> {
    const from = message.from ?? this.settings.mailFrom;
    if (!from) throw new MailNotConfiguredError();
    const response = await this.fetchFn(
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(from)}/sendMail`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await this.accessToken()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            subject: message.subject,
            body: message.html
              ? { contentType: 'HTML', content: message.html }
              : { contentType: 'Text', content: message.text },
            toRecipients: [{ emailAddress: { address: message.to } }],
            internetMessageHeaders: automaticHeaders(),
          },
          saveToSentItems: true,
        }),
      },
    );
    if (response.status !== 202) {
      let code = String(response.status);
      try {
        const body = (await response.json()) as { error?: { code?: string; message?: string } };
        code = `${response.status} ${body.error?.code ?? ''} ${body.error?.message ?? ''}`.trim();
      } catch {
        // Not JSON.
      }
      throw new Error(`Microsoft 365 did not accept the email: ${code}`);
    }
  }
}

/** Used when Microsoft 365 is not set up: every send fails with a clear message. */
export class UnconfiguredMailer implements Mailer {
  async send(): Promise<void> {
    throw new MailNotConfiguredError();
  }
}

/** Where system email goes when the organisation uses Google Workspace mail instead of Microsoft 365. */
export interface GoogleMailerOptions {
  provider: () => Promise<'microsoft' | 'google'>;
  connectors: MailConnectorFactory;
  /** The server's fallback sender, when a message names none. */
  mailFrom?: string | null;
}

/**
 * Sends through whichever mail provider is chosen right now (Admin, SSO Provider; the setup
 * wizard can change it while the process runs): the Microsoft 365 app, or the Google
 * Workspace support mailbox. Fails clearly when the chosen one is not set up.
 */
export class RuntimeMailer implements Mailer {
  private current: { key: string; mailer: GraphMailer } | null = null;

  constructor(
    private readonly microsoft: () => Promise<AppConfig['microsoft']>,
    private readonly fetchFn: FetchFn = fetch,
    private readonly google?: GoogleMailerOptions,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    if (this.google && (await this.google.provider()) === 'google') {
      const from = message.from ?? this.google.mailFrom;
      if (!from) throw new MailNotConfiguredError();
      const mailbox = await this.google.connectors.forMailbox(from);
      if (!mailbox) throw new MailNotConfiguredError();
      await mailbox.send({
        to: [message.to],
        cc: [],
        subject: message.subject,
        text: message.text,
        html: message.html,
        automatic: 'auto-generated',
        attachments: [],
      });
      return;
    }
    const settings = await this.microsoft();
    if (!settings) throw new MailNotConfiguredError();
    const key = `${settings.tenantId}|${settings.clientId}|${settings.clientSecret}|${settings.mailFrom}`;
    if (this.current?.key !== key) {
      this.current = { key, mailer: new GraphMailer(settings, this.fetchFn) };
    }
    return this.current.mailer.send(message);
  }
}
