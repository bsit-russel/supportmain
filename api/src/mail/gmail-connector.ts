import { randomUUID } from 'node:crypto';
import {
  type InboundAttachment,
  type InboundMail,
  type MailAddress,
  type MailboxConnector,
  type MailConnectorFactory,
  type OutboundMail,
  type SentMail,
} from './connector';
import {
  GOOGLE_ENDPOINTS,
  GoogleClient,
  GoogleError,
  type FetchFn,
  type GoogleEndpoints,
  type GoogleSettings,
} from './google-client';
import { buildMime } from './mime';
import { parseIdList } from './parse';

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId?: string;
  internalDate?: string;
  payload?: GmailPart;
}

/** Headers that decide whether an email is automatic or a reply (everything else is ignored). */
const WANTED_HEADERS = new Set([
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

const base64url = (data: string): Buffer => Buffer.from(data, 'base64url');

function decodeBytes(bytes: Buffer, charset: string | null): string {
  try {
    return new TextDecoder(charset?.trim().toLowerCase() || 'utf-8').decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

/** Reads RFC 2047 "encoded words" (=?UTF-8?B?...?=) in a header such as a subject or a name. */
export function decodeHeaderText(value: string): string {
  const withoutGaps = value.replace(
    /(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?)/g,
    '$1',
  );
  return withoutGaps.replace(
    /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g,
    (_all, charset: string, encoding: string, text: string) => {
      const bytes =
        encoding.toLowerCase() === 'b'
          ? Buffer.from(text, 'base64')
          : Buffer.from(
              text
                .replace(/_/g, ' ')
                .replace(/=([0-9a-fA-F]{2})/g, (_m, hex: string) =>
                  String.fromCharCode(parseInt(hex, 16)),
                ),
              'latin1',
            );
      return decodeBytes(bytes, charset.split('*')[0] ?? null);
    },
  );
}

/** Splits `"Smith, Ann" <ann@x.test>, bob@y.test` into addresses (commas inside quotes or brackets stay). */
export function parseAddressList(header: string | undefined): MailAddress[] {
  if (!header) return [];
  const items: string[] = [];
  let current = '';
  let quoted = false;
  let angle = false;
  for (const char of header) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === '<') angle = true;
    else if (!quoted && char === '>') angle = false;
    if (char === ',' && !quoted && !angle) {
      items.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  items.push(current);
  const result: MailAddress[] = [];
  for (const item of items) {
    const text = item.trim();
    if (!text) continue;
    const bracket = /^(.*)<([^<>]*)>\s*$/.exec(text);
    const address = (bracket ? bracket[2]! : text).trim();
    const name = bracket
      ? decodeHeaderText(
          bracket[1]!
            .trim()
            .replace(/^"(.*)"$/, '$1')
            .replace(/\\(.)/g, '$1'),
        ).trim()
      : '';
    if (address.includes('@')) result.push({ address, name: name || null });
  }
  return result;
}

const headerMap = (headers: GmailHeader[] | undefined): Record<string, string> => {
  const map: Record<string, string> = {};
  for (const h of headers ?? []) {
    const name = h.name.toLowerCase();
    if (!(name in map)) map[name] = h.value;
  }
  return map;
};

const charsetOf = (contentType: string | undefined): string | null =>
  /charset="?([^";\s]+)/i.exec(contentType ?? '')?.[1] ?? null;

const angle = (id: string): string => `<${id.replace(/^<|>$/g, '')}>`;

/**
 * Reads and sends mail for the support mailbox through the Gmail API, signed in as that
 * mailbox itself (OAuth refresh token, scope gmail.modify). The token reaches this one mailbox
 * only. Like the Microsoft connector it asks every 30 seconds, so the server needs no inbound
 * connection from Google.
 */
export class GmailMailbox implements MailboxConnector {
  constructor(
    private readonly google: GoogleClient,
    private readonly mailbox: string,
    /** The mailbox the admin signed in as, when known. */
    private readonly signedInAs: string | null = null,
  ) {}

  /**
   * The token reaches whichever mailbox signed in. If that is not the support mailbox (the
   * address was changed later, or the wrong account signed in), nothing is read or sent, so
   * a person's own inbox never turns into tickets.
   */
  private assertSupportMailbox(): void {
    if (this.signedInAs && this.signedInAs.toLowerCase() !== this.mailbox.trim().toLowerCase()) {
      throw new Error(
        `Google is signed in as ${this.signedInAs}, not ${this.mailbox}. ` +
          'Click Reconnect in Admin, SSO Provider and sign in as the support mailbox, or fix the mailbox address in Admin, Mail.',
      );
    }
  }

  async check(): Promise<void> {
    const profile = await this.google.json<{ emailAddress?: string }>('GET', '/users/me/profile');
    const connected = profile.emailAddress?.toLowerCase();
    if (connected && connected !== this.mailbox.trim().toLowerCase()) {
      throw new Error(
        `Google is signed in as ${profile.emailAddress}, not ${this.mailbox}. ` +
          'Reconnect and sign in as the support mailbox, or fix the mailbox address in Admin, Mail.',
      );
    }
    await this.google.json('GET', '/users/me/messages', {
      query: { q: 'in:inbox', maxResults: '1' },
    });
  }

  async fetchNew(limit: number, since: Date): Promise<InboundMail[]> {
    this.assertSupportMailbox();
    // The search lists newest first. List every id since the start point (ids only, so it is
    // cheap), then work through the oldest ones, so a busy inbox is read in order and nothing
    // is skipped. Asked from a second earlier; the exact filter below removes the extras.
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.google.json<{
        messages?: { id: string }[];
        nextPageToken?: string;
      }>('GET', '/users/me/messages', {
        query: {
          q: `in:inbox after:${Math.floor(since.getTime() / 1000) - 1}`,
          maxResults: '500',
          ...(pageToken ? { pageToken } : {}),
        },
      });
      for (const m of page.messages ?? []) ids.push(m.id);
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < 50_000);
    const oldest = ids.reverse().slice(0, limit);
    const mails: InboundMail[] = [];
    for (const id of oldest) {
      const message = await this.google.json<GmailMessage>(
        'GET',
        `/users/me/messages/${encodeURIComponent(id)}`,
        { query: { format: 'full' } },
      );
      const mail = await this.toMail(message);
      if (mail.receivedAt >= since) mails.push(mail);
    }
    return mails.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  }

  private async toMail(m: GmailMessage): Promise<InboundMail> {
    const all = headerMap(m.payload?.headers);
    const headers: Record<string, string> = {};
    for (const name of WANTED_HEADERS) if (all[name] !== undefined) headers[name] = all[name]!;
    const attachments: InboundAttachment[] = [];
    const fileLoader = (body: GmailPart['body']) => async () => {
      if (body?.attachmentId) {
        const file = await this.google.json<{ data?: string }>(
          'GET',
          `/users/me/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(body.attachmentId)}`,
        );
        return base64url(file.data ?? '');
      }
      return base64url(body?.data ?? '');
    };
    /**
     * The text and HTML a part contributes. Inside multipart/alternative the versions are
     * alternatives of one another; inside mixed and related, later text parts continue the
     * message (a mail app may put a picture or file between two paragraphs).
     */
    const walk = async (part: GmailPart): Promise<{ text: string | null; html: string | null }> => {
      const type = (part.mimeType ?? '').toLowerCase();
      const own = headerMap(part.headers);
      if (type.startsWith('multipart/')) {
        const results: { text: string | null; html: string | null }[] = [];
        for (const child of part.parts ?? []) results.push(await walk(child));
        const join = (
          pick: (r: { text: string | null; html: string | null }) => string | null,
          glue: string,
        ) => {
          const found = results.map(pick).filter((v): v is string => v !== null);
          return found.length > 0 ? found.join(glue) : null;
        };
        if (type === 'multipart/alternative') {
          // One version of the same content: take each kind from the last child that has it.
          return {
            text: [...results].reverse().find((r) => r.text !== null)?.text ?? null,
            html: [...results].reverse().find((r) => r.html !== null)?.html ?? null,
          };
        }
        return { text: join((r) => r.text, '\n'), html: join((r) => r.html, '') };
      }
      const named = Boolean(part.filename);
      const bodyType = type === 'text/plain' || type === 'text/html';
      if (!named && bodyType && (part.body?.data || part.body?.attachmentId)) {
        // Large bodies come as an attachment id instead of inline data.
        const bytes = part.body.data ? base64url(part.body.data) : await fileLoader(part.body)();
        const content = decodeBytes(bytes, charsetOf(own['content-type']));
        return type === 'text/plain'
          ? { text: content, html: null }
          : { text: null, html: content };
      }
      if (!named && !part.body?.attachmentId && !part.body?.data) return { text: null, html: null };
      const contentId = own['content-id']?.replace(/^\s*<|>\s*$/g, '') || null;
      attachments.push({
        name: part.filename ? decodeHeaderText(part.filename) : 'file',
        contentType: type || 'application/octet-stream',
        size: part.body?.size ?? 0,
        // Only a picture the HTML refers to by its Content-ID is "inline"; a photo that is
        // merely shown inline by the sender's mail app is still a file to keep.
        inline: contentId !== null && type.startsWith('image/'),
        contentId,
        load: fileLoader(part.body),
      });
      return { text: null, html: null };
    };
    const { text, html } = m.payload ? await walk(m.payload) : { text: null, html: null };
    const from = parseAddressList(all['from'])[0] ?? parseAddressList(all['sender'])[0];
    return {
      providerId: m.id,
      internetMessageId: all['message-id'] ? angle(all['message-id'].trim()) : null,
      inReplyTo: all['in-reply-to'] ?? null,
      references: parseIdList(all['references']).map((id) => `<${id}>`),
      from: from ?? { address: '', name: null },
      to: parseAddressList(all['to']),
      cc: parseAddressList(all['cc']),
      subject: decodeHeaderText(all['subject'] ?? ''),
      text: html === null ? (text ?? '') : text,
      html,
      headers,
      receivedAt: new Date(Number(m.internalDate) || Date.now()),
      attachments,
    };
  }

  async markProcessed(providerId: string): Promise<void> {
    await this.google.request(
      'POST',
      `/users/me/messages/${encodeURIComponent(providerId)}/modify`,
      {
        json: { removeLabelIds: ['UNREAD'] },
      },
    );
  }

  /** The mailbox's own copy of an earlier email, found by the id we saved or else by its Message-ID. */
  private async original(
    providerId: string | null,
    internetMessageId: string,
  ): Promise<{ threadId: string; messageId: string; references: string[] } | null> {
    const read = async (id: string) => {
      try {
        const m = await this.google.json<GmailMessage>(
          'GET',
          `/users/me/messages/${encodeURIComponent(id)}`,
          { query: { format: 'metadata', metadataHeaders: ['Message-ID', 'References'] } },
        );
        const h = headerMap(m.payload?.headers);
        return {
          threadId: m.threadId ?? '',
          messageId: h['message-id'] ? angle(h['message-id'].trim()) : angle(internetMessageId),
          references: parseIdList(h['references']).map(angle),
        };
      } catch (error) {
        // Not found (404), or an id that is not a Gmail id at all (400, for example one saved
        // while the other mail provider was in use): look the email up by its Message-ID instead.
        if (error instanceof GoogleError && (error.status === 404 || error.status === 400)) {
          return null;
        }
        throw error;
      }
    };
    const found = providerId ? await read(providerId) : null;
    if (found?.threadId) return found;
    const search = await this.google.json<{ messages?: { id: string }[] }>(
      'GET',
      '/users/me/messages',
      {
        query: {
          q: `rfc822msgid:${internetMessageId.replace(/^<|>$/g, '')}`,
          maxResults: '1',
          includeSpamTrash: 'true',
        },
      },
    );
    const id = search.messages?.[0]?.id;
    const again = id && id !== providerId ? await read(id) : null;
    return again?.threadId ? again : null;
  }

  async send(mail: OutboundMail): Promise<SentMail> {
    this.assertSupportMailbox();
    const domain = this.mailbox.split('@')[1] ?? 'localhost';
    const original = mail.replyTo
      ? await this.original(mail.replyTo.providerId, mail.replyTo.internetMessageId)
      : null;
    const messageId = `<sm-${randomUUID()}@${domain}>`;
    const parentId =
      original?.messageId ?? (mail.replyTo ? angle(mail.replyTo.internetMessageId) : null);
    const raw = buildMime({
      from: this.mailbox,
      to: mail.to,
      cc: mail.cc,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: mail.attachments,
      messageId,
      inReplyTo: parentId,
      references: parentId ? [...(original?.references ?? []), parentId] : [],
    });
    const sent = await this.google.json<{ id: string }>('POST', '/users/me/messages/send', {
      json: {
        raw: Buffer.from(raw, 'utf8').toString('base64url'),
        ...(original?.threadId ? { threadId: original.threadId } : {}),
      },
    });
    // Gmail may give the email its own Message-ID, which is the one a customer's answer will
    // point at, so read it back. The email is sent either way.
    try {
      const m = await this.google.json<GmailMessage>(
        'GET',
        `/users/me/messages/${encodeURIComponent(sent.id)}`,
        { query: { format: 'metadata', metadataHeaders: ['Message-ID'] } },
      );
      const real = headerMap(m.payload?.headers)['message-id'];
      if (real) return { internetMessageId: angle(real.trim()) };
    } catch {
      // Fall through to the one we made.
    }
    return { internetMessageId: messageId };
  }
}

export class GoogleConnectorFactory implements MailConnectorFactory {
  private client: { key: string; google: GoogleClient } | null = null;

  /** `source` looks the settings up each time (they can change while the system runs). */
  constructor(
    private readonly source: () => Promise<GoogleSettings | null>,
    private readonly endpoints: GoogleEndpoints = GOOGLE_ENDPOINTS,
    private readonly fetchFn?: FetchFn,
  ) {}

  async forMailbox(address: string): Promise<MailboxConnector | null> {
    const settings = await this.source();
    if (!settings) return null;
    const key = `${settings.clientId}|${settings.clientSecret}|${settings.refreshToken}`;
    // One client (and so one access token) is reused until the settings change.
    if (this.client?.key !== key) {
      this.client = { key, google: new GoogleClient(settings, this.endpoints, this.fetchFn) };
    }
    return new GmailMailbox(this.client.google, address, settings.connectedAddress ?? null);
  }
}
