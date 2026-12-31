import { randomUUID } from 'node:crypto';
import {
  MailThrottledError,
  type InboundMail,
  type MailboxConnector,
  type OutboundMail,
  type SentMail,
  type SeenFilter,
} from './connector';

/** What the fake records for each email it was asked to send. */
export interface SentRecord extends OutboundMail {
  internetMessageId: string;
  /** The header values a mail app would see. */
  inReplyTo: string | null;
  references: string[];
}

/** A mailbox that lives in memory, for tests and for trying the flow without Microsoft 365. */
export class FakeMailbox implements MailboxConnector {
  readonly sent: SentRecord[] = [];
  private inbox: InboundMail[] = [];
  private processed = new Set<string>();
  /** Set to make the next calls fail, like a mailbox that is down or throttling. */
  failWith: Error | null = null;
  /** Fail this many sends (then work), for retry tests. */
  failSends = 0;
  /** What the failing sends fail with; left empty they are "slow down" answers. */
  sendError: Error | null = null;

  constructor(readonly address = 'mailbox.test') {}

  deliver(mail: Partial<InboundMail> & Pick<InboundMail, 'from' | 'subject'>): InboundMail {
    const full: InboundMail = {
      providerId: randomUUID(),
      internetMessageId: `<${randomUUID()}@sender.test>`,
      inReplyTo: null,
      references: [],
      to: [{ address: this.address, name: null }],
      cc: [],
      text: '',
      html: null,
      headers: {},
      senderVerified: true,
      receivedAt: new Date(),
      attachments: [],
      ...mail,
    };
    this.inbox.push(full);
    return full;
  }

  unread(): InboundMail[] {
    return this.inbox.filter((m) => !this.processed.has(m.providerId));
  }

  check(): Promise<void> {
    return this.failWith ? Promise.reject(this.failWith) : Promise.resolve();
  }

  async fetchNew(limit: number, since: Date, seen?: SeenFilter): Promise<InboundMail[]> {
    if (this.failWith) throw this.failWith;
    // Like Microsoft's mailbox, mail that was already read is still listed.
    const listed = this.inbox
      .filter((m) => m.receivedAt >= since)
      .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
    const done = seen ? await seen(listed.map((m) => m.providerId)) : new Set<string>();
    return listed.filter((m) => !done.has(m.providerId)).slice(0, limit);
  }

  markProcessed(providerId: string): Promise<void> {
    this.processed.add(providerId);
    return Promise.resolve();
  }

  send(mail: OutboundMail): Promise<SentMail> {
    if (this.failWith) return Promise.reject(this.failWith);
    if (this.failSends > 0) {
      this.failSends -= 1;
      return Promise.reject(this.sendError ?? new MailThrottledError(1));
    }
    const internetMessageId = `<${randomUUID()}@${this.address}>`;
    this.sent.push({
      ...mail,
      internetMessageId,
      inReplyTo: mail.replyTo?.internetMessageId ?? null,
      references: mail.replyTo ? [mail.replyTo.internetMessageId] : [],
    });
    return Promise.resolve({ internetMessageId });
  }
}
