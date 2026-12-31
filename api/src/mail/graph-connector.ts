import {
  type InboundAttachment,
  type InboundMail,
  type MailAddress,
  type MailboxConnector,
  type MailConnectorFactory,
  type OutboundMail,
  type SentMail,
  type SeenFilter,
} from './connector';
import { senderVerified } from './sender-auth';
import { GraphClient, GraphError, type FetchFn, type MicrosoftSettings } from './graph-client';
import { parseIdList } from './parse';

interface GraphRecipient {
  emailAddress?: { address?: string; name?: string };
}

interface GraphMessage {
  id: string;
  internetMessageId?: string;
  subject?: string;
  from?: GraphRecipient;
  sender?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  body?: { contentType?: string; content?: string };
  receivedDateTime?: string;
  hasAttachments?: boolean;
  internetMessageHeaders?: { name: string; value: string }[];
}

interface GraphAttachment {
  id: string;
  '@odata.type'?: string;
  name?: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
  contentId?: string | null;
}

/** Microsoft only lets an app add `x-` headers, so Auto-Submitted can't be set here. */
export const automaticHeaders = () => [
  { name: 'X-Auto-Response-Suppress', value: 'OOF, AutoReply, DR, RN, NRN' },
];

/** The most pages of already-handled mail one read goes through. */
const MAX_PAGES = 200;

/** Headers that decide whether an email is automatic or a reply (everything else is ignored). */
const WANTED_HEADERS = new Set([
  'authentication-results',
  'x-ms-exchange-organization-authas',
  'auto-submitted',
  'precedence',
  'x-auto-response-suppress',
  'x-autoreply',
  'x-autorespond',
  'list-id',
  'content-type',
  'return-path',
  'in-reply-to',
  'references',
]);

const toAddress = (r: GraphRecipient | undefined): MailAddress => ({
  address: r?.emailAddress?.address?.trim() ?? '',
  name: r?.emailAddress?.name?.trim() || null,
});

const toAddresses = (list: GraphRecipient[] | undefined): MailAddress[] =>
  (list ?? []).map(toAddress).filter((a) => a.address);

/**
 * Reads and sends mail for one shared mailbox through Microsoft Graph, using the app's own
 * credentials (application permissions Mail.ReadWrite and Mail.Send). Exchange limits the app
 * to that one mailbox (docs/entra-setup.md). Checking by asking every 30 seconds needs no
 * inbound connection to the server.
 */
export class GraphMailbox implements MailboxConnector {
  private readonly user: string;

  constructor(
    private readonly graph: GraphClient,
    mailbox: string,
  ) {
    this.user = `/users/${encodeURIComponent(mailbox)}`;
  }

  async check(): Promise<void> {
    await this.graph.json('GET', `${this.user}/mailFolders/inbox/messages?$top=1&$select=id`);
  }

  async fetchNew(limit: number, since: Date, seen?: SeenFilter): Promise<InboundMail[]> {
    const select =
      'id,internetMessageId,subject,from,sender,toRecipients,ccRecipients,body,receivedDateTime,hasAttachments,internetMessageHeaders';
    let next: string | undefined =
      `${this.user}/mailFolders/inbox/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since.toISOString()}`)}` +
      `&$orderby=${encodeURIComponent('receivedDateTime asc')}&$top=${limit}&$select=${select}`;
    const mails: InboundMail[] = [];
    // Further pages are read only while the ones so far hold mail already dealt with.
    for (let pages = 0; next && mails.length < limit && pages < MAX_PAGES; pages++) {
      const page: { value: GraphMessage[]; '@odata.nextLink'?: string } = await this.graph.json(
        'GET',
        next,
        undefined,
        // The text version of the body: Exchange turns the HTML into text for us.
        { prefer: 'outlook.body-content-type="text"' },
      );
      const done = seen ? await seen(page.value.map((m) => m.id)) : new Set<string>();
      for (const m of page.value) {
        if (mails.length >= limit) break;
        if (!done.has(m.id)) mails.push(await this.toMail(m));
      }
      next = page['@odata.nextLink'];
    }
    return mails;
  }

  private async toMail(m: GraphMessage): Promise<InboundMail> {
    const headers: Record<string, string> = {};
    for (const h of m.internetMessageHeaders ?? []) {
      const name = h.name.toLowerCase();
      // The first of a name is kept: the provider's own lines are above the sender's.
      if (WANTED_HEADERS.has(name) && !(name in headers)) headers[name] = h.value;
    }
    const from = toAddress(m.from ?? m.sender);
    const isHtml = m.body?.contentType?.toLowerCase() === 'html';
    // The list asks for the text version (Exchange converts it better than we can), so the
    // HTML version, kept for showing signatures and formatting, is a second small request.
    const html = isHtml ? (m.body?.content ?? '') : await this.htmlBody(m.id);
    return {
      providerId: m.id,
      internetMessageId: m.internetMessageId ?? null,
      inReplyTo: headers['in-reply-to'] ?? null,
      references: parseIdList(headers['references']).map((id) => `<${id}>`),
      from,
      to: toAddresses(m.toRecipients),
      cc: toAddresses(m.ccRecipients),
      subject: m.subject ?? '',
      text: isHtml ? null : (m.body?.content ?? ''),
      html,
      headers,
      senderVerified: senderVerified({
        provider: 'microsoft',
        from: from.address,
        results: headers['authentication-results'],
        authAs: headers['x-ms-exchange-organization-authas'],
      }),
      receivedAt: new Date(m.receivedDateTime ?? Date.now()),
      attachments: m.hasAttachments ? await this.listAttachments(m.id) : [],
    };
  }

  /** The email's HTML body, or null when it has none or it can't be fetched (text is enough). */
  private async htmlBody(messageId: string): Promise<string | null> {
    try {
      const m = await this.graph.json<GraphMessage>(
        'GET',
        `${this.user}/messages/${encodeURIComponent(messageId)}?$select=body`,
        undefined,
        { prefer: 'outlook.body-content-type="html"' },
      );
      return m.body?.contentType?.toLowerCase() === 'html' ? (m.body.content ?? null) : null;
    } catch {
      return null;
    }
  }

  async listAttachments(messageId: string): Promise<InboundAttachment[]> {
    const list = await this.graph.json<{ value: GraphAttachment[] }>(
      'GET',
      `${this.user}/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId`,
    );
    return list.value
      .filter((a) => a['@odata.type'] === '#microsoft.graph.fileAttachment')
      .map((a) => ({
        name: a.name ?? 'file',
        contentType: a.contentType ?? 'application/octet-stream',
        size: a.size ?? 0,
        inline: a.isInline === true,
        contentId: a.contentId ? a.contentId.replace(/^<|>$/g, '') : null,
        load: async () => {
          const response = await this.graph.request(
            'GET',
            `${this.user}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(a.id)}/$value`,
          );
          return Buffer.from(await response.arrayBuffer());
        },
      }));
  }

  async markProcessed(providerId: string): Promise<void> {
    await this.graph.request('PATCH', `${this.user}/messages/${encodeURIComponent(providerId)}`, {
      json: { isRead: true },
    });
  }

  /** The mailbox's own id for an email with this Message-ID, wherever it now is; null if none. */
  private async findByMessageId(internetMessageId: string): Promise<string | null> {
    const quoted = internetMessageId.replace(/'/g, "''");
    try {
      const found = await this.graph.json<{ value?: { id: string }[] }>(
        'GET',
        `${this.user}/messages?$filter=${encodeURIComponent(`internetMessageId eq '${quoted}'`)}&$select=id&$top=1`,
      );
      return found.value?.[0]?.id ?? null;
    } catch (error) {
      // Looking it up is only a help; without it the email goes out as before. A throttle
      // (MailThrottledError) is not a GraphError and goes on to the outbox's retry.
      if (error instanceof GraphError) return null;
      throw error;
    }
  }

  async send(mail: OutboundMail): Promise<SentMail> {
    // A reply is made from the customer's own email, which gives it the right threading headers;
    // otherwise a fresh email is made. Either way it is a draft until sent, so its Message-ID is known.
    const recipients = (list: string[]) => list.map((address) => ({ emailAddress: { address } }));
    const content = {
      subject: mail.subject,
      body: mail.html
        ? { contentType: 'HTML', content: mail.html }
        : { contentType: 'Text', content: mail.text },
      toRecipients: recipients(mail.to),
      ccRecipients: recipients(mail.cc),
    };
    const headers = mail.automatic ? automaticHeaders() : null;
    let draft: { id: string; internetMessageId?: string } | null = null;
    if (mail.replyTo) {
      // Reply from the mailbox's copy of the earlier email, which carries the conversation's
      // headers. Its id changes when mail is moved to another folder, so when the saved id is
      // missing or stale, find the email again by its Message-ID.
      const replyFrom = async (id: string) => {
        try {
          // An id from another mailbox type (the provider was switched) is "malformed" (400).
          const create = (body: object) =>
            this.graph
              .json<{ id: string }>(
                'POST',
                `${this.user}/messages/${encodeURIComponent(id)}/createReply`,
                body,
              )
              .catch((error: unknown) => {
                if (error instanceof GraphError && error.status === 400) return null;
                throw error;
              });
          // Headers can only be set while the draft is made. If they are refused, the reply
          // still goes, threaded, without them.
          const reply =
            (headers ? await create({ message: { internetMessageHeaders: headers } }) : null) ??
            (await create({}));
          if (!reply) return null;
          return await this.graph.json<{ id: string; internetMessageId?: string }>(
            'PATCH',
            `${this.user}/messages/${encodeURIComponent(reply.id)}`,
            content,
          );
        } catch (error) {
          // Someone deleted the earlier email: the caller tries another copy or sends fresh
          // (the ticket number in the subject still threads the answer).
          if (error instanceof GraphError && error.status === 404) return null;
          throw error;
        }
      };
      const saved = mail.replyTo.providerId;
      draft = saved ? await replyFrom(saved) : null;
      if (!draft) {
        const found = await this.findByMessageId(mail.replyTo.internetMessageId);
        if (found && found !== saved) draft = await replyFrom(found);
      }
    }
    const sending: { id: string; internetMessageId?: string } =
      draft ??
      (await this.graph.json('POST', `${this.user}/messages`, {
        ...content,
        ...(headers ? { internetMessageHeaders: headers } : {}),
      }));
    for (const a of mail.attachments) {
      await this.graph.request(
        'POST',
        `${this.user}/messages/${encodeURIComponent(sending.id)}/attachments`,
        {
          json: {
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: a.name,
            contentType: a.contentType,
            contentBytes: a.content.toString('base64'),
            ...(a.contentId ? { isInline: true, contentId: a.contentId } : {}),
          },
        },
      );
    }
    await this.graph.request(
      'POST',
      `${this.user}/messages/${encodeURIComponent(sending.id)}/send`,
    );
    if (!sending.internetMessageId) {
      // Still sent; a customer's answer will thread by the ticket number in the subject.
      return { internetMessageId: `sent-${sending.id}@graph.invalid` };
    }
    return { internetMessageId: sending.internetMessageId };
  }
}

export class GraphConnectorFactory implements MailConnectorFactory {
  private client: { key: string; graph: GraphClient } | null = null;

  /**
   * `source` is the app settings, or a function that looks them up each time (the setup
   * wizard can change them while the system runs).
   */
  constructor(
    private readonly source: MicrosoftSettings | null | (() => Promise<MicrosoftSettings | null>),
    private readonly fetchFn?: FetchFn,
  ) {}

  forMailbox(address: string): MailboxConnector | null | Promise<MailboxConnector | null> {
    const source = this.source;
    return typeof source === 'function'
      ? source().then((settings) => this.build(settings, address))
      : this.build(source, address);
  }

  private build(settings: MicrosoftSettings | null, address: string): MailboxConnector | null {
    if (!settings) return null;
    const key = `${settings.tenantId}|${settings.clientId}|${settings.clientSecret}`;
    // One client (and so one access token) is reused until the settings change.
    if (this.client?.key !== key) {
      this.client = { key, graph: new GraphClient(settings, this.fetchFn) };
    }
    return new GraphMailbox(this.client.graph, address);
  }
}
