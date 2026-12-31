import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GoogleEndpoints } from './google-client';

/**
 * A small pretend Google, for tests: the OAuth token address and the parts of the Gmail API
 * that SupportMain uses (profile, list, read, mark as read, send, attachments), speaking the
 * same JSON as the real ones. It lets the Google connector run end to end without a Google
 * Workspace account. It cannot show what the real Google sign-in or console does; see the
 * set-up guide for the one-off real test.
 */

export interface FakeGmailFile {
  filename: string;
  mimeType: string;
  content: Buffer;
  /** Shown inside the HTML, like a signature logo. */
  contentId?: string;
  /** Sent in the message body instead of as an attachment id (small files, like Gmail). */
  inlineData?: boolean;
}

export interface FakeGmailMessage {
  /** What Gmail's sender check said; left out, the sender passes it. */
  authResults?: string;
  /** Raw header values, as they arrive (so encoded words are left for the connector). */
  from: string;
  to?: string;
  cc?: string;
  subject: string;
  text?: string;
  html?: string;
  /** Character set of the text and HTML parts' bytes. */
  charset?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  headers?: Record<string, string>;
  files?: FakeGmailFile[];
  date?: Date;
  labels?: string[];
}

interface StoredMessage {
  id: string;
  threadId: string;
  internalDate: number;
  labelIds: string[];
  headers: { name: string; value: string }[];
  payload: unknown;
  attachments: Map<string, Buffer>;
}

export interface FakeSent {
  id: string;
  threadId: string | null;
  raw: string;
  /** Header values by lower-case name. */
  headers: Record<string, string>;
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export class FakeGmail {
  readonly address: string;
  endpoints: GoogleEndpoints = { authUrl: '', tokenUrl: '', apiBase: '' };
  private server: Server | null = null;
  private readonly messages: StoredMessage[] = [];
  readonly sent: FakeSent[] = [];
  /** The one-time code the pretend consent screen hands out, and what it signs in as. */
  readonly codes = new Map<string, string>();
  /** The refresh token Google would have given out, and whether it still works. */
  refreshToken = 'refresh-token-1';
  revoked = false;
  tokenRequests = 0;
  /** How many requests failed with these answers before things work again. */
  private failures: { status: number; body: unknown; headers: Record<string, string> }[] = [];
  /** Every request that reached the Gmail API, as "METHOD path". */
  readonly calls: string[] = [];
  /** The Message-ID Gmail gives sent mail (real Gmail replaces ours). */
  rewriteMessageIds = true;

  constructor(
    readonly clientId = 'fake-client.apps.googleusercontent.com',
    readonly clientSecret = 'fake-client-secret',
    address = 'support@example.test',
  ) {
    this.address = address;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    this.endpoints = {
      authUrl: `${base}/o/oauth2/v2/auth`,
      tokenUrl: `${base}/token`,
      apiBase: `${base}/gmail/v1`,
    };
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  /** Makes the next Gmail API calls fail with this answer. */
  failNext(
    status: number,
    body: unknown = {},
    headers: Record<string, string> = {},
    times = 1,
  ): void {
    for (let i = 0; i < times; i++) this.failures.push({ status, body, headers });
  }

  /** Puts an email in the inbox the way Gmail stores it (parts as base64url, headers raw). */
  deliver(input: FakeGmailMessage): StoredMessage {
    const id = randomUUID().replace(/-/g, '').slice(0, 16);
    const charset = input.charset ?? 'UTF-8';
    const encode = (s: string): Buffer =>
      charset.toLowerCase() === 'iso-8859-1' ? Buffer.from(s, 'latin1') : Buffer.from(s, 'utf8');
    const attachments = new Map<string, Buffer>();
    const domain = input.from.slice(input.from.lastIndexOf('@') + 1).replace(/[^a-z0-9.-].*$/i, '');
    const headers = [
      // Gmail puts its own check of the sender above everything the sender wrote.
      {
        name: 'Authentication-Results',
        value: input.authResults ?? `mx.google.com; dmarc=pass (p=NONE) header.from=${domain}`,
      },
      { name: 'From', value: input.from },
      { name: 'To', value: input.to ?? this.address },
      ...(input.cc ? [{ name: 'Cc', value: input.cc }] : []),
      { name: 'Subject', value: input.subject },
      { name: 'Message-ID', value: input.messageId ?? `<${randomUUID()}@mail.example>` },
      ...(input.inReplyTo ? [{ name: 'In-Reply-To', value: input.inReplyTo }] : []),
      ...(input.references ? [{ name: 'References', value: input.references }] : []),
      ...Object.entries(input.headers ?? {}).map(([name, value]) => ({ name, value })),
    ];
    const textPart = (type: string, content: string) => ({
      mimeType: type,
      filename: '',
      headers: [{ name: 'Content-Type', value: `${type}; charset="${charset}"` }],
      body: { size: content.length, data: b64u(encode(content)) },
    });
    const bodyParts: unknown[] = [];
    if (input.text !== undefined) bodyParts.push(textPart('text/plain', input.text));
    if (input.html !== undefined) bodyParts.push(textPart('text/html', input.html));
    const alternative =
      bodyParts.length === 1
        ? bodyParts[0]
        : {
            mimeType: 'multipart/alternative',
            filename: '',
            headers: [],
            body: { size: 0 },
            parts: bodyParts,
          };
    const fileParts = (input.files ?? []).map((f) => {
      const attachmentId = f.inlineData ? undefined : `att-${randomUUID().slice(0, 8)}`;
      if (attachmentId) attachments.set(attachmentId, f.content);
      return {
        mimeType: f.mimeType,
        filename: f.filename,
        headers: [
          { name: 'Content-Type', value: `${f.mimeType}; name="${f.filename}"` },
          {
            name: 'Content-Disposition',
            value: `${f.contentId ? 'inline' : 'attachment'}; filename="${f.filename}"`,
          },
          ...(f.contentId ? [{ name: 'Content-ID', value: `<${f.contentId}>` }] : []),
        ],
        body: attachmentId
          ? { size: f.content.length, attachmentId }
          : { size: f.content.length, data: b64u(f.content) },
      };
    });
    const payload =
      fileParts.length > 0
        ? {
            mimeType: 'multipart/mixed',
            filename: '',
            headers,
            body: { size: 0 },
            parts: [alternative, ...fileParts],
          }
        : {
            ...(alternative as { headers: { name: string; value: string }[] }),
            headers: [
              ...headers,
              ...(alternative as { headers: { name: string; value: string }[] }).headers,
            ],
          };
    const stored: StoredMessage = {
      id,
      threadId: `t-${id}`,
      internalDate: (input.date ?? new Date()).getTime(),
      labelIds: input.labels ?? ['INBOX', 'UNREAD'],
      headers,
      payload,
      attachments,
    };
    this.messages.push(stored);
    return stored;
  }

  isUnread(id: string): boolean {
    return this.messages.find((m) => m.id === id)?.labelIds.includes('UNREAD') ?? false;
  }

  /** What the consent screen would do once the admin signs in as `address`: a one-time code. */
  issueCode(): string {
    const code = `code-${randomUUID().slice(0, 8)}`;
    this.codes.set(code, this.address);
    return code;
  }

  private json(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private async body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const method = req.method ?? 'GET';
    if (url.pathname === '/token') return this.token(await this.body(req), res);

    const prefix = '/gmail/v1/users/me';
    if (!url.pathname.startsWith(prefix)) return this.json(res, 404, {});
    this.calls.push(`${method} ${url.pathname.slice(prefix.length)}`);
    if (req.headers.authorization !== 'Bearer access-token') {
      return this.json(res, 401, {
        error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' },
      });
    }
    const failure = this.failures.shift();
    if (failure) return this.json(res, failure.status, failure.body, failure.headers);
    const path = url.pathname.slice(prefix.length);

    if (method === 'GET' && path === '/profile') {
      return this.json(res, 200, { emailAddress: this.address });
    }
    if (method === 'GET' && path === '/messages') return this.list(url, res);
    if (method === 'POST' && path === '/messages/send') return this.send(await this.body(req), res);
    const match = /^\/messages\/([^/]+)(?:\/(modify|attachments\/(.+)))?$/.exec(path);
    if (!match) return this.json(res, 404, { error: { code: 404, message: 'Not Found' } });
    const wanted = decodeURIComponent(match[1]!);
    // Like Gmail, an id that is not Gmail-shaped at all (another provider's) is a 400, not a 404.
    if (!/^[0-9a-f]{16}$/.test(wanted)) {
      return this.json(res, 400, {
        error: { code: 400, message: 'Invalid id value', status: 'INVALID_ARGUMENT' },
      });
    }
    const message = this.messages.find((m) => m.id === wanted);
    if (!message)
      return this.json(res, 404, {
        error: { code: 404, message: 'Requested entity was not found.' },
      });
    if (method === 'GET' && !match[2]) return this.read(message, url, res);
    if (method === 'GET' && match[3]) {
      const data = message.attachments.get(decodeURIComponent(match[3]));
      if (!data)
        return this.json(res, 404, { error: { code: 404, message: 'Attachment not found' } });
      return this.json(res, 200, { size: data.length, data: b64u(data) });
    }
    if (method === 'POST' && match[2] === 'modify') {
      const change = JSON.parse(await this.body(req)) as {
        removeLabelIds?: string[];
        addLabelIds?: string[];
      };
      message.labelIds = [
        ...message.labelIds.filter((l) => !(change.removeLabelIds ?? []).includes(l)),
        ...(change.addLabelIds ?? []),
      ];
      return this.json(res, 200, {
        id: message.id,
        threadId: message.threadId,
        labelIds: message.labelIds,
      });
    }
    return this.json(res, 404, {});
  }

  private token(body: string, res: ServerResponse): void {
    this.tokenRequests += 1;
    const form = new URLSearchParams(body);
    if (
      form.get('client_id') !== this.clientId ||
      form.get('client_secret') !== this.clientSecret
    ) {
      return this.json(res, 401, {
        error: 'invalid_client',
        error_description: 'The OAuth client was not found.',
      });
    }
    if (form.get('grant_type') === 'authorization_code') {
      const address = this.codes.get(form.get('code') ?? '');
      if (!address || !form.get('code_verifier')) {
        return this.json(res, 400, { error: 'invalid_grant', error_description: 'Bad Request' });
      }
      this.codes.delete(form.get('code')!);
      return this.json(res, 200, {
        access_token: 'access-token',
        refresh_token: this.refreshToken,
        expires_in: 3599,
        scope: 'https://www.googleapis.com/auth/gmail.modify',
        token_type: 'Bearer',
      });
    }
    if (form.get('refresh_token') !== this.refreshToken || this.revoked) {
      return this.json(res, 400, {
        error: 'invalid_grant',
        error_description: 'Token has been expired or revoked.',
      });
    }
    return this.json(res, 200, {
      access_token: 'access-token',
      expires_in: 3599,
      token_type: 'Bearer',
    });
  }

  private list(url: URL, res: ServerResponse): void {
    const q = url.searchParams.get('q') ?? '';
    const after = /after:(\d+)/.exec(q)?.[1];
    const rfc = /rfc822msgid:(\S+)/.exec(q)?.[1];
    let found = this.messages.filter((m) => !m.labelIds.includes('SENT') || rfc !== undefined);
    if (q.includes('in:inbox')) found = found.filter((m) => m.labelIds.includes('INBOX'));
    if (after) found = found.filter((m) => m.internalDate >= Number(after) * 1000);
    if (rfc) {
      found = found.filter((m) =>
        m.headers.some((h) => h.name === 'Message-ID' && h.value.replace(/^<|>$/g, '') === rfc),
      );
    }
    found = [...found].sort((a, b) => b.internalDate - a.internalDate);
    const size = Number(url.searchParams.get('maxResults') ?? 100);
    const start = Number(url.searchParams.get('pageToken') ?? 0);
    const page = found.slice(start, start + size);
    this.json(res, 200, {
      ...(page.length > 0
        ? { messages: page.map((m) => ({ id: m.id, threadId: m.threadId })) }
        : {}),
      ...(start + size < found.length ? { nextPageToken: String(start + size) } : {}),
      resultSizeEstimate: found.length,
    });
  }

  private read(m: StoredMessage, url: URL, res: ServerResponse): void {
    const format = url.searchParams.get('format') ?? 'full';
    const base = {
      id: m.id,
      threadId: m.threadId,
      labelIds: m.labelIds,
      internalDate: String(m.internalDate),
    };
    if (format === 'metadata') {
      const wanted = url.searchParams.getAll('metadataHeaders').map((h) => h.toLowerCase());
      return this.json(res, 200, {
        ...base,
        payload: { headers: m.headers.filter((h) => wanted.includes(h.name.toLowerCase())) },
      });
    }
    this.json(res, 200, { ...base, payload: m.payload });
  }

  private send(body: string, res: ServerResponse): void {
    const input = JSON.parse(body) as { raw: string; threadId?: string };
    const raw = Buffer.from(input.raw, 'base64url').toString('utf8');
    const head = raw.split('\r\n\r\n')[0]!.replace(/\r\n[ \t]+/g, ' ');
    const headers: Record<string, string> = {};
    for (const line of head.split('\r\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 16);
    const messageId = this.rewriteMessageIds
      ? `<CAF${id}@mail.gmail.test>`
      : (headers['message-id'] ?? '');
    const sent: FakeSent = {
      id,
      threadId: input.threadId ?? null,
      raw,
      headers: { ...headers, 'message-id': messageId },
    };
    this.sent.push(sent);
    this.messages.push({
      id,
      threadId: input.threadId ?? `t-${id}`,
      internalDate: Date.now(),
      labelIds: ['SENT'],
      headers: [{ name: 'Message-ID', value: messageId }],
      payload: { headers: [{ name: 'Message-ID', value: messageId }] },
      attachments: new Map(),
    });
    this.json(res, 200, { id, threadId: input.threadId ?? `t-${id}`, labelIds: ['SENT'] });
  }
}
