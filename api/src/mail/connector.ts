/**
 * The mailbox connector: what every mailbox type (Microsoft 365 through Graph first, others
 * later) has to do. The rest of the app only knows this interface, so a new mailbox type is
 * one new class, and the tests use the in-memory one (fake-mailbox.ts).
 */

export interface MailAddress {
  address: string;
  name: string | null;
}

export interface InboundAttachment {
  name: string;
  contentType: string;
  size: number;
  /** Inline pictures (a signature logo, say) are not kept as attachments. */
  inline: boolean;
  /** The Content-ID an inline picture is referred to by in the HTML (without angle brackets). */
  contentId?: string | null;
  /** Fetches the content; only called for files that are within the size limit. */
  load(): Promise<Buffer>;
}

/** An email read from the mailbox. */
export interface InboundMail {
  /** The mailbox's own ID for it, used to mark it done and to reply in the same thread. */
  providerId: string;
  /** The Message-ID header, with or without angle brackets; null if the sender left it out. */
  internetMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  /** The plain-text body, when the mailbox gave one. */
  text: string | null;
  /** The HTML body, when there was one. Cleaned before it is stored (`sanitiseMailHtml`). */
  html: string | null;
  /** Header names in lower case. Only the few that decide whether it is an automatic email. */
  headers: Record<string, string>;
  /** The provider confirmed that the From line is genuine (see sender-auth.ts). */
  senderVerified: boolean;
  receivedAt: Date;
  attachments: InboundAttachment[];
}

export interface OutboundAttachment {
  name: string;
  contentType: string;
  content: Buffer;
  /** Set for a picture shown inside the HTML body (a signature logo) rather than listed. */
  contentId?: string;
}

/** An email to send from the mailbox. */
export interface OutboundMail {
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  /** The HTML version (the reply font and signature); the text above is its plain copy. */
  html?: string;
  /** When set, the email is sent as a reply to this one, so mail apps thread it. */
  replyTo?: { providerId: string | null; internetMessageId: string };
  /** Set on mail no person wrote, so other mail systems don't answer it. */
  automatic?: 'auto-generated' | 'auto-replied';
  attachments: OutboundAttachment[];
}

/** Which of these mailbox ids have already been dealt with. */
export type SeenFilter = (providerIds: string[]) => Promise<ReadonlySet<string>>;

export interface SentMail {
  /** The Message-ID the email went out with, for threading the customer's answer. */
  internetMessageId: string;
}

/** The mailbox said "too many requests": try again after the given time. */
export class MailThrottledError extends Error {
  constructor(
    public readonly retryAfterSeconds: number,
    detail = 'The mailbox asked us to slow down.',
  ) {
    super(detail);
    this.name = 'MailThrottledError';
  }
}

export interface MailboxConnector {
  /** Checks that the mailbox can be reached and read (used by Admin, Mail, Test connection). */
  check(): Promise<void>;
  /**
   * Emails in the inbox received at or after `since`, oldest first, at most `limit`. Those
   * `seen` names are passed over before the limit is counted, so any number of emails sharing
   * one time can't keep the same ones filling every read. Mail that arrived before `since` is
   * never offered.
   */
  fetchNew(limit: number, since: Date, seen?: SeenFilter): Promise<InboundMail[]>;
  /** Marks an email as read in the mailbox once it has been dealt with. */
  markProcessed(providerId: string): Promise<void>;
  send(mail: OutboundMail): Promise<SentMail>;
}

/** Makes the connector for an organisation's mailbox; null when no mail is set up on the server. */
export interface MailConnectorFactory {
  forMailbox(address: string): MailboxConnector | null | Promise<MailboxConnector | null>;
}

export const MAIL_CONNECTORS = Symbol('MAIL_CONNECTORS');
