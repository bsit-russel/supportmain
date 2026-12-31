import { describe, expect, it, vi } from 'vitest';
import { MailThrottledError, type MailboxConnector } from './connector';
import { GraphConnectorFactory } from './graph-connector';

const settings = {
  tenantId: '11111111-2222-3333-4444-555555555555',
  clientId: '66666666-7777-8888-9999-000000000000',
  clientSecret: 'shh',
  mailFrom: null,
};
const MAILBOX = 'desk@mailbox.test';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function connector(routes: Record<string, Handler>) {
  const calls: { method: string; url: string; body: unknown; headers: Record<string, string> }[] =
    [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const href = String(url);
    if (href.includes('/oauth2/v2.0/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
    }
    const key = `${init.method ?? 'GET'} ${href.replace('https://graph.microsoft.com/v1.0', '').split('?')[0]}`;
    calls.push({
      method: init.method ?? 'GET',
      url: href,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    const handler = routes[key];
    if (!handler) throw new Error(`unexpected ${key}`);
    return handler(href, init);
  });
  const mailbox = new GraphConnectorFactory(
    settings,
    fetchFn as unknown as typeof fetch,
  ).forMailbox(MAILBOX) as MailboxConnector;
  return { mailbox, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const user = `/users/${encodeURIComponent(MAILBOX)}`;

describe('Microsoft Graph mailbox', () => {
  it('has no connector when Microsoft 365 is not set up', () => {
    expect(new GraphConnectorFactory(null).forMailbox(MAILBOX)).toBeNull();
  });

  it('reads unread mail, oldest first, as text, keeping only the headers that matter', async () => {
    const { mailbox, calls } = connector({
      [`GET ${user}/mailFolders/inbox/messages`]: () =>
        json({
          value: [
            {
              id: 'AAA',
              internetMessageId: '<abc@sender.test>',
              subject: 'Printer',
              from: { emailAddress: { address: 'pat@acme.test', name: 'Pat' } },
              toRecipients: [{ emailAddress: { address: MAILBOX } }],
              ccRecipients: [{ emailAddress: { address: 'boss@acme.test', name: 'Boss' } }],
              body: { contentType: 'text', content: 'It is jammed' },
              receivedDateTime: '2026-12-18T10:00:00Z',
              hasAttachments: true,
              internetMessageHeaders: [
                { name: 'In-Reply-To', value: '<prev@x.test>' },
                { name: 'References', value: '<one@x.test> <prev@x.test>' },
                { name: 'Auto-Submitted', value: 'auto-replied' },
                { name: 'X-Secret-Internal', value: 'ignored' },
              ],
            },
          ],
        }),
      [`GET ${user}/messages/AAA/attachments`]: () =>
        json({
          value: [
            {
              id: 'f1',
              '@odata.type': '#microsoft.graph.fileAttachment',
              name: 'a.txt',
              contentType: 'text/plain',
              size: 3,
              isInline: false,
            },
            { id: 'i1', '@odata.type': '#microsoft.graph.itemAttachment', name: 'mail' },
          ],
        }),
      [`GET ${user}/messages/AAA/attachments/f1/$value`]: () => new Response('abc'),
      // The HTML version is a second, small request (the list asks for text).
      [`GET ${user}/messages/AAA`]: () =>
        json({ body: { contentType: 'html', content: '<p>It is <b>jammed</b></p>' } }),
    });
    const [mail] = await mailbox.fetchNew(10, new Date('2026-12-18T09:00:00Z'));
    const list = calls[0]!;
    expect(decodeURIComponent(list.url)).toContain(
      '$filter=receivedDateTime ge 2026-12-18T09:00:00.000Z',
    );
    expect(decodeURIComponent(list.url)).toContain('$orderby=receivedDateTime asc');
    expect(decodeURIComponent(list.url)).toContain('$top=10');
    expect(list.headers.prefer).toContain('body-content-type="text"');
    expect(list.headers.authorization).toBe('Bearer tok');
    expect(mail).toMatchObject({
      providerId: 'AAA',
      internetMessageId: '<abc@sender.test>',
      subject: 'Printer',
      text: 'It is jammed',
      html: '<p>It is <b>jammed</b></p>',
      from: { address: 'pat@acme.test', name: 'Pat' },
      cc: [{ address: 'boss@acme.test', name: 'Boss' }],
      inReplyTo: '<prev@x.test>',
      references: ['<one@x.test>', '<prev@x.test>'],
    });
    expect(mail!.headers).toEqual({
      'in-reply-to': '<prev@x.test>',
      references: '<one@x.test> <prev@x.test>',
      'auto-submitted': 'auto-replied',
    });
    expect(mail!.attachments).toHaveLength(1);
    expect(mail!.attachments[0]).toMatchObject({ name: 'a.txt', size: 3, inline: false });
    expect((await mail!.attachments[0]!.load()).toString()).toBe('abc');
  });

  it('reads on to the next page past mail already dealt with', async () => {
    const message = (id: string) => ({
      id,
      from: { emailAddress: { address: 'pat@acme.test' } },
      body: { contentType: 'html', content: '' },
      receivedDateTime: '2026-12-18T10:00:00Z',
    });
    const next = 'https://graph.microsoft.com/v1.0/next-page';
    const { mailbox } = connector({
      [`GET ${user}/mailFolders/inbox/messages`]: () =>
        json({ value: [message('old-1'), message('old-2')], '@odata.nextLink': next }),
      ['GET /next-page']: () => json({ value: [message('new-1')] }),
    });
    const mails = await mailbox.fetchNew(2, new Date('2026-12-18T09:00:00Z'), (ids) =>
      Promise.resolve(new Set(ids.filter((id) => id.startsWith('old')))),
    );
    expect(mails.map((m) => m.providerId)).toEqual(['new-1']);
  });

  it('marks mail as read once dealt with', async () => {
    const { mailbox, calls } = connector({
      [`PATCH ${user}/messages/AAA`]: () => json({}),
    });
    await mailbox.markProcessed('AAA');
    expect(calls[0]!.body).toEqual({ isRead: true });
  });

  it('sends a reply from the customer’s email so it threads, then sends it', async () => {
    const { mailbox, calls } = connector({
      [`POST ${user}/messages/AAA/createReply`]: () => json({ id: 'DRAFT' }, 201),
      [`PATCH ${user}/messages/DRAFT`]: () =>
        json({ id: 'DRAFT', internetMessageId: '<out@mailbox.test>' }),
      [`POST ${user}/messages/DRAFT/attachments`]: () => json({}, 201),
      [`POST ${user}/messages/DRAFT/send`]: () => new Response(null, { status: 202 }),
    });
    const sent = await mailbox.send({
      to: ['pat@acme.test'],
      cc: ['boss@acme.test'],
      subject: '[261218-0001] Printer',
      text: 'Open tray 2.',
      replyTo: { providerId: 'AAA', internetMessageId: '<abc@sender.test>' },
      attachments: [
        { name: 'guide.pdf', contentType: 'application/pdf', content: Buffer.from('pdf') },
      ],
    });
    expect(sent.internetMessageId).toBe('<out@mailbox.test>');
    expect(calls.map((c) => `${c.method} ${c.url.split('/v1.0')[1]!.replace(user, '')}`)).toEqual([
      'POST /messages/AAA/createReply',
      'PATCH /messages/DRAFT',
      'POST /messages/DRAFT/attachments',
      'POST /messages/DRAFT/send',
    ]);
    expect(calls[1]!.body).toEqual({
      subject: '[261218-0001] Printer',
      body: { contentType: 'Text', content: 'Open tray 2.' },
      toRecipients: [{ emailAddress: { address: 'pat@acme.test' } }],
      ccRecipients: [{ emailAddress: { address: 'boss@acme.test' } }],
    });
    expect(calls[2]!.body).toMatchObject({
      name: 'guide.pdf',
      contentBytes: Buffer.from('pdf').toString('base64'),
    });
  });

  it('sends a fresh email when the customer’s email was deleted from the mailbox', async () => {
    const { mailbox, calls } = connector({
      [`POST ${user}/messages/GONE/createReply`]: () =>
        json({ error: { code: 'ErrorItemNotFound', message: 'gone' } }, 404),
      [`GET ${user}/messages`]: () => json({ value: [] }),
      [`POST ${user}/messages`]: () =>
        json({ id: 'D3', internetMessageId: '<n@mailbox.test>' }, 201),
      [`POST ${user}/messages/D3/send`]: () => new Response(null, { status: 202 }),
    });
    const sent = await mailbox.send({
      to: ['pat@acme.test'],
      cc: [],
      subject: 'Hi',
      text: 'Hello',
      replyTo: { providerId: 'GONE', internetMessageId: '<x@y.test>' },
      attachments: [],
    });
    expect(sent.internetMessageId).toBe('<n@mailbox.test>');
    expect(calls).toHaveLength(4);
  });

  it('finds a moved email by its Message-ID and still replies in its conversation', async () => {
    const { mailbox, calls } = connector({
      [`POST ${user}/messages/OLD/createReply`]: () => json({ error: { code: 'x' } }, 404),
      [`GET ${user}/messages`]: () => json({ value: [{ id: 'MOVED' }] }),
      [`POST ${user}/messages/MOVED/createReply`]: () => json({ id: 'D4' }, 201),
      [`PATCH ${user}/messages/D4`]: () =>
        json({ id: 'D4', internetMessageId: '<r@mailbox.test>' }),
      [`POST ${user}/messages/D4/send`]: () => new Response(null, { status: 202 }),
    });
    const sent = await mailbox.send({
      to: ['pat@acme.test'],
      cc: [],
      subject: 'Hi',
      text: 'Hello',
      replyTo: { providerId: 'OLD', internetMessageId: "<it's@y.test>" },
      attachments: [],
    });
    expect(sent.internetMessageId).toBe('<r@mailbox.test>');
    const lookup = calls.find((c) => c.method === 'GET')!;
    expect(decodeURIComponent(lookup.url)).toContain("internetMessageId eq '<it''s@y.test>'");
  });

  it('looks the earlier email up when only its Message-ID is known (an app-made ticket)', async () => {
    const { mailbox } = connector({
      [`GET ${user}/messages`]: () => json({ value: [{ id: 'SENT1' }] }),
      [`POST ${user}/messages/SENT1/createReply`]: () => json({ id: 'D5' }, 201),
      [`PATCH ${user}/messages/D5`]: () =>
        json({ id: 'D5', internetMessageId: '<s@mailbox.test>' }),
      [`POST ${user}/messages/D5/send`]: () => new Response(null, { status: 202 }),
    });
    const sent = await mailbox.send({
      to: ['pat@acme.test'],
      cc: [],
      subject: 'Hi',
      text: 'Hello',
      replyTo: { providerId: null, internetMessageId: '<first@mailbox.test>' },
      attachments: [],
    });
    expect(sent.internetMessageId).toBe('<s@mailbox.test>');
  });

  it('sends a fresh email when there is nothing to reply to', async () => {
    const { mailbox, calls } = connector({
      [`POST ${user}/messages`]: () =>
        json({ id: 'D2', internetMessageId: '<new@mailbox.test>' }, 201),
      [`POST ${user}/messages/D2/send`]: () => new Response(null, { status: 202 }),
    });
    const sent = await mailbox.send({
      to: ['pat@acme.test'],
      cc: [],
      subject: 'Hi',
      text: 'Hello',
      attachments: [],
    });
    expect(sent.internetMessageId).toBe('<new@mailbox.test>');
    expect(calls).toHaveLength(2);
  });

  it('says when Microsoft is throttling, and for how long', async () => {
    const { mailbox } = connector({
      [`GET ${user}/mailFolders/inbox/messages`]: () =>
        new Response('{}', { status: 429, headers: { 'retry-after': '42' } }),
    });
    const error = await mailbox.fetchNew(5, new Date()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailThrottledError);
    expect((error as MailThrottledError).retryAfterSeconds).toBe(42);
  });

  it('reports a refusal clearly, without secrets', async () => {
    const { mailbox } = connector({
      [`GET ${user}/mailFolders/inbox/messages`]: () =>
        json({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }, 403),
    });
    const error = String(await mailbox.check().catch((e: unknown) => e));
    expect(error).toContain('403 ErrorAccessDenied Access is denied.');
    expect(error).not.toContain('shh');
  });
});
