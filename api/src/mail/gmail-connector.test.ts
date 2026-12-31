import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MailThrottledError } from './connector';
import { RuntimeMailer } from './mailer';
import { ProviderConnectorFactory } from './provider-connector';
import { FakeGmail } from './fake-gmail';
import {
  decodeHeaderText,
  GmailMailbox,
  GoogleConnectorFactory,
  parseAddressList,
} from './gmail-connector';
import { GoogleAuthError, GoogleClient, GoogleError } from './google-client';

const fake = new FakeGmail();

const client = (refreshToken = fake.refreshToken) =>
  new GoogleClient(
    { clientId: fake.clientId, clientSecret: fake.clientSecret, refreshToken },
    fake.endpoints,
  );
const mailbox = () => new GmailMailbox(client(), fake.address);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** Pulls the text of each base64 part out of the raw email we sent, by content type. */
function partsOf(raw: string): { type: string; text: string }[] {
  const found: { type: string; text: string }[] = [];
  const re = /Content-Type: ([^;\r\n]+)[^\r\n]*\r\n(?:[^\r\n]+\r\n)*?\r\n([A-Za-z0-9+/=\r\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    if (m[1]!.startsWith('multipart')) continue;
    found.push({
      type: m[1]!,
      text: Buffer.from(m[2]!.replace(/\s/g, ''), 'base64').toString('utf8'),
    });
  }
  return found;
}

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.revoked = false;
  fake.rewriteMessageIds = true;
});

describe('header helpers', () => {
  it('reads encoded words in subjects and names', () => {
    expect(decodeHeaderText('=?UTF-8?B?Q2Fmw6k=?=')).toBe('Café');
    expect(decodeHeaderText('=?UTF-8?Q?Jos=C3=A9_Smith?=')).toBe('José Smith');
    expect(decodeHeaderText('=?ISO-8859-1?Q?Andr=E9?=')).toBe('André');
    // Adjacent encoded words join without the gap between them.
    expect(decodeHeaderText('=?UTF-8?B?Q2Fm?= =?UTF-8?B?w6k=?=')).toBe('Café');
    expect(decodeHeaderText('plain text')).toBe('plain text');
  });

  it('splits address lists without breaking quoted commas', () => {
    expect(
      parseAddressList('"Smith, Ann" <ann@x.test>, bob@y.test, =?UTF-8?B?Sm9zw6k=?= <j@z.test>'),
    ).toEqual([
      { address: 'ann@x.test', name: 'Smith, Ann' },
      { address: 'bob@y.test', name: null },
      { address: 'j@z.test', name: 'José' },
    ]);
    expect(parseAddressList(undefined)).toEqual([]);
    expect(parseAddressList('undisclosed-recipients:;')).toEqual([]);
  });
});

describe('Gmail connector: reading', () => {
  it('checks the mailbox and refuses a sign-in for another address', async () => {
    await expect(mailbox().check()).resolves.toBeUndefined();
    await expect(new GmailMailbox(client(), 'someone.else@example.test').check()).rejects.toThrow(
      /signed in as support@example.test, not someone.else@example.test/,
    );
  });

  it('turns a Gmail message into an inbound email', async () => {
    const sent = fake.deliver({
      from: '"Smith, Ann" <ann@customer.test>',
      to: `Support <${fake.address}>`,
      cc: 'bob@customer.test',
      subject: '=?UTF-8?B?UHJpbnRlciBjYWbDqQ==?=',
      text: 'The printer is broken',
      html: '<p>The printer is <b>broken</b></p>',
      messageId: '<abc@customer.test>',
      inReplyTo: '<prev@support.test>',
      references: '<first@support.test> <prev@support.test>',
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Other': 'ignored' },
      date: ago(5),
    });
    const [mail] = await mailbox().fetchNew(10, ago(10));
    expect(mail).toMatchObject({
      providerId: sent.id,
      internetMessageId: '<abc@customer.test>',
      inReplyTo: '<prev@support.test>',
      references: ['<first@support.test>', '<prev@support.test>'],
      from: { address: 'ann@customer.test', name: 'Smith, Ann' },
      to: [{ address: fake.address, name: 'Support' }],
      cc: [{ address: 'bob@customer.test', name: null }],
      subject: 'Printer café',
      text: 'The printer is broken',
      html: '<p>The printer is <b>broken</b></p>',
    });
    expect(mail!.headers).toEqual({
      'authentication-results': expect.stringContaining('mx.google.com'),
      'auto-submitted': 'auto-replied',
      'in-reply-to': '<prev@support.test>',
      references: '<first@support.test> <prev@support.test>',
    });
    expect(mail!.receivedAt.getTime()).toBe(sent.internalDate);
  });

  it('reads HTML-only mail, other character sets and attachments', async () => {
    const logo = Buffer.from('PNGDATA');
    const report = Buffer.from('%PDF-report');
    fake.deliver({
      from: 'a@customer.test',
      subject: 'Report',
      html: '<p>Caf\u00e9 <img src="cid:logo1"></p>',
      charset: 'iso-8859-1',
      files: [
        {
          filename: 'logo.png',
          mimeType: 'image/png',
          content: logo,
          contentId: 'logo1',
          inlineData: true,
        },
        { filename: 'report.pdf', mimeType: 'application/pdf', content: report },
      ],
      date: ago(4),
    });
    const mail = (await mailbox().fetchNew(50, ago(4.5))).find((m) => m.subject === 'Report')!;
    expect(mail.html).toBe('<p>Café <img src="cid:logo1"></p>');
    expect(mail.text).toBeNull();
    expect(mail.attachments.map((a) => [a.name, a.inline, a.contentId, a.size])).toEqual([
      ['logo.png', true, 'logo1', 7],
      ['report.pdf', false, null, 11],
    ]);
    // Small files come with the message; larger ones are fetched when asked for.
    expect(await mail.attachments[0]!.load()).toEqual(logo);
    expect(await mail.attachments[1]!.load()).toEqual(report);
  });

  it('gives mail oldest first, only since the start point, and the oldest when over the limit', async () => {
    const since = ago(140);
    const ids = [30, 20, 10].map(
      (m, i) =>
        fake.deliver({ from: 'x@c.test', subject: `old-${i}`, text: 'x', date: ago(m + 100) }).id,
    );
    fake.deliver({ from: 'x@c.test', subject: 'before', text: 'x', date: ago(500) });
    const all = (await mailbox().fetchNew(500, since)).filter((m) => m.subject.startsWith('old-'));
    expect(all.map((m) => m.providerId)).toEqual(ids);
    // Over the limit it works through the oldest first, so nothing older is ever skipped.
    const two = (await mailbox().fetchNew(2, since)).filter((m) => m.subject.startsWith('old-'));
    expect(two.map((m) => m.providerId)).toEqual(ids.slice(0, 2));
  });

  it('marks mail as read, and leaves read mail in the offer like the Microsoft connector', async () => {
    const m = fake.deliver({ from: 'x@c.test', subject: 'mark', text: 'x', date: ago(2) });
    expect(fake.isUnread(m.id)).toBe(true);
    await mailbox().markProcessed(m.id);
    expect(fake.isUnread(m.id)).toBe(false);
    expect((await mailbox().fetchNew(500, ago(3))).some((x) => x.providerId === m.id)).toBe(true);
  });
});

describe('Gmail connector: sending', () => {
  it('sends a fresh email as plain text and HTML with the mailbox as sender', async () => {
    const result = await mailbox().send({
      to: ['ann@customer.test'],
      cc: ['bob@customer.test'],
      subject: '[260101-0001] Printer café',
      text: 'We are on it',
      html: '<p>We are on it</p>',
      attachments: [],
    });
    const last = fake.sent.at(-1)!;
    expect(last.threadId).toBeNull();
    expect(last.headers).toMatchObject({
      from: fake.address,
      to: 'ann@customer.test',
      cc: 'bob@customer.test',
      subject: '=?UTF-8?B?WzI2MDEwMS0wMDAxXSBQcmludGVyIGNhZsOp?=',
      'mime-version': '1.0',
    });
    expect(last.headers['content-type']).toMatch(/^multipart\/alternative; boundary=/);
    expect(partsOf(last.raw)).toEqual([
      { type: 'text/plain', text: 'We are on it' },
      { type: 'text/html', text: '<p>We are on it</p>' },
    ]);
    // The Message-ID is the one Gmail gave the sent copy, which the customer's answer points at.
    expect(result.internetMessageId).toBe(last.headers['message-id']);
    expect(result.internetMessageId).toMatch(/^<CAF.+@mail\.gmail\.test>$/);
  });

  it('keeps our own Message-ID when Gmail keeps it', async () => {
    fake.rewriteMessageIds = false;
    const result = await mailbox().send({
      to: ['a@c.test'],
      cc: [],
      subject: 's',
      text: 't',
      attachments: [],
    });
    expect(result.internetMessageId).toMatch(/^<sm-.+@example\.test>$/);
    expect(fake.sent.at(-1)!.headers['message-id']).toBe(result.internetMessageId);
  });

  it('sends a reply in the customer’s conversation', async () => {
    const original = fake.deliver({
      from: 'ann@customer.test',
      subject: 'Printer',
      text: 'help',
      messageId: '<orig@customer.test>',
      references: '<root@support.test>',
      date: ago(1),
    });
    await mailbox().send({
      to: ['ann@customer.test'],
      cc: [],
      subject: '[260101-0001] Printer',
      text: 'Reply',
      replyTo: { providerId: original.id, internetMessageId: '<orig@customer.test>' },
      attachments: [],
    });
    const last = fake.sent.at(-1)!;
    expect(last.threadId).toBe(original.threadId);
    expect(last.headers['in-reply-to']).toBe('<orig@customer.test>');
    expect(last.headers['references']).toBe('<root@support.test> <orig@customer.test>');
  });

  it('finds the earlier email again by its Message-ID when the saved id is stale', async () => {
    const original = fake.deliver({
      from: 'ann@customer.test',
      subject: 'Printer',
      text: 'help',
      messageId: '<stale@customer.test>',
      date: ago(1),
    });
    await mailbox().send({
      to: ['ann@customer.test'],
      cc: [],
      subject: 's',
      text: 'Reply',
      replyTo: { providerId: 'AAMkAGI2NGVhZTVl=', internetMessageId: '<stale@customer.test>' },
      attachments: [],
    });
    expect(fake.sent.at(-1)!.threadId).toBe(original.threadId);
  });

  it('still sends, with the right headers, when the earlier email was deleted', async () => {
    await mailbox().send({
      to: ['ann@customer.test'],
      cc: [],
      subject: '[260101-0002] x',
      text: 'Reply',
      replyTo: { providerId: 'gone-id', internetMessageId: 'deleted@customer.test' },
      attachments: [],
    });
    const last = fake.sent.at(-1)!;
    expect(last.threadId).toBeNull();
    expect(last.headers['in-reply-to']).toBe('<deleted@customer.test>');
  });

  it('attaches files, shows pictures inside the HTML, and encodes accented names', async () => {
    await mailbox().send({
      to: ['ann@customer.test'],
      cc: [],
      subject: 'Files',
      text: 'see attached',
      html: '<p>logo <img src="cid:sig1"></p>',
      attachments: [
        { name: 'Verslag é.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1') },
        {
          name: 'logo.png',
          contentType: 'image/png',
          content: Buffer.from('PNG'),
          contentId: 'sig1',
        },
      ],
    });
    const last = fake.sent.at(-1)!;
    expect(last.headers['content-type']).toMatch(/^multipart\/mixed/);
    expect(last.raw).toContain(
      'Content-Disposition: attachment; filename="Verslag _.pdf"; filename*=UTF-8\'\'Verslag%20%C3%A9.pdf',
    );
    expect(last.raw).toContain('Content-ID: <sig1>');
    expect(last.raw).toContain('Content-Type: multipart/related');
    expect(partsOf(last.raw).map((p) => p.type)).toEqual([
      'text/plain',
      'text/html',
      'image/png',
      'application/pdf',
    ]);
  });

  it('never lets typed text add a header', async () => {
    await mailbox().send({
      to: ['a@c.test\r\nBcc: spy@evil.test'],
      cc: [],
      subject: 'Hello\r\nBcc: spy@evil.test',
      text: 't',
      attachments: [],
    });
    const head = fake.sent.at(-1)!.raw.split('\r\n\r\n')[0]!;
    expect(head.split('\r\n').filter((l) => /^bcc:/i.test(l))).toEqual([]);
  });
});

describe('Gmail connector: failures', () => {
  it('turns Google’s slow-down answers into a throttle with the wait', async () => {
    fake.failNext(429, { error: { code: 429, message: 'Too many' } }, { 'retry-after': '120' });
    await expect(mailbox().check()).rejects.toMatchObject({
      name: 'MailThrottledError',
      retryAfterSeconds: 120,
    });
    fake.failNext(403, {
      error: {
        code: 403,
        message: 'Rate Limit Exceeded',
        errors: [{ reason: 'userRateLimitExceeded' }],
      },
    });
    await expect(mailbox().check()).rejects.toBeInstanceOf(MailThrottledError);
    fake.failNext(503, {});
    await expect(mailbox().check()).rejects.toMatchObject({ retryAfterSeconds: 60 });
  });

  it('reports other refusals plainly', async () => {
    fake.failNext(403, {
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'Gmail API has not been used in project 1 before',
      },
    });
    await expect(mailbox().check()).rejects.toThrow(
      /Google refused the request: 403 PERMISSION_DENIED Gmail API has not been used/,
    );
    fake.failNext(500, { error: { code: 500, message: 'Backend Error' } });
    await expect(mailbox().check()).rejects.toBeInstanceOf(GoogleError);
  });

  it('asks for a reconnect when Google no longer accepts the saved sign-in', async () => {
    fake.revoked = true;
    const error = await mailbox()
      .check()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleAuthError);
    expect((error as Error).message).toMatch(/Token has been expired or revoked.*Reconnect/s);
    // A wrong client secret is the same family of problem, and never echoes the secret.
    fake.revoked = false;
    const wrong = new GoogleClient(
      { clientId: fake.clientId, clientSecret: 'nope', refreshToken: fake.refreshToken },
      fake.endpoints,
    );
    const wrongError = await new GmailMailbox(wrong, fake.address).check().catch((e: unknown) => e);
    expect((wrongError as Error).message).not.toContain('nope');
  });

  it('reuses one access token for many calls', async () => {
    const c = client();
    const before = fake.tokenRequests;
    const box = new GmailMailbox(c, fake.address);
    await box.check();
    await box.check();
    expect(fake.tokenRequests - before).toBe(1);
  });
});

describe('Google connector factory', () => {
  it('gives no connector until the mailbox is connected, then one shared client', async () => {
    let settings: { clientId: string; clientSecret: string; refreshToken: string } | null = null;
    const factory = new GoogleConnectorFactory(async () => settings, fake.endpoints);
    expect(await factory.forMailbox(fake.address)).toBeNull();
    settings = {
      clientId: fake.clientId,
      clientSecret: fake.clientSecret,
      refreshToken: fake.refreshToken,
    };
    const box = await factory.forMailbox(fake.address);
    await expect(box!.check()).resolves.toBeUndefined();
  });
});

describe('choosing the mail provider', () => {
  it('uses the connector of the chosen provider, looked up each time', async () => {
    let provider: 'microsoft' | 'google' = 'microsoft';
    const factory = new ProviderConnectorFactory(
      async () => provider,
      { forMailbox: () => 'microsoft-connector' as never },
      { forMailbox: () => 'google-connector' as never },
    );
    expect(await factory.forMailbox('a@b.test')).toBe('microsoft-connector');
    provider = 'google';
    expect(await factory.forMailbox('a@b.test')).toBe('google-connector');
  });

  it('sends system email (invites, password resets) from the support mailbox through Gmail', async () => {
    const connectors = new GoogleConnectorFactory(
      async () => ({
        clientId: fake.clientId,
        clientSecret: fake.clientSecret,
        refreshToken: fake.refreshToken,
      }),
      fake.endpoints,
    );
    let provider: 'microsoft' | 'google' = 'google';
    const mailer = new RuntimeMailer(async () => null, fetch, {
      provider: async () => provider,
      connectors,
    });
    await mailer.send({
      from: fake.address,
      to: 'new.agent@acme.test',
      subject: 'Your invite',
      text: 'Welcome',
      html: '<p>Welcome</p>',
    });
    expect(fake.sent.at(-1)!.headers).toMatchObject({
      from: fake.address,
      to: 'new.agent@acme.test',
      subject: 'Your invite',
    });
    // Without a sender it fails clearly, and Microsoft 365 not being set up is not an error for Google.
    await expect(mailer.send({ to: 'x@y.test', subject: 's', text: 't' })).rejects.toThrow(
      /not set up/,
    );
    provider = 'microsoft';
    await expect(
      mailer.send({ from: fake.address, to: 'x@y.test', subject: 's', text: 't' }),
    ).rejects.toThrow(/not set up/);
  });
});

describe('review fixes', () => {
  it('reads every message when more than 500 are waiting, oldest first', async () => {
    const big = new FakeGmail(
      'big.apps.googleusercontent.com',
      'big-secret',
      'support@example.test',
    );
    await big.start();
    try {
      for (let i = 0; i < 620; i++) {
        big.deliver({
          from: 'x@c.test',
          subject: `n${i}`,
          text: 'x',
          date: new Date(Date.now() - (700 - i) * 1000),
        });
      }
      const box = new GmailMailbox(
        new GoogleClient(
          {
            clientId: big.clientId,
            clientSecret: big.clientSecret,
            refreshToken: big.refreshToken,
          },
          big.endpoints,
        ),
        big.address,
      );
      const since = new Date(Date.now() - 800 * 1000);
      const first = await box.fetchNew(50, since);
      expect(first.map((m) => m.subject)).toEqual(Array.from({ length: 50 }, (_, i) => `n${i}`));
      const all = await box.fetchNew(1000, since);
      expect(all).toHaveLength(620);
    } finally {
      await big.stop();
    }
  });

  it('reads nothing and sends nothing when Google is signed in as another mailbox', async () => {
    fake.deliver({ from: 'x@c.test', subject: 'private', text: 'x', date: ago(1) });
    const box = new GmailMailbox(client(), 'support@elsewhere.test', fake.address);
    await expect(box.fetchNew(10, ago(5))).rejects.toThrow(
      /signed in as support@example.test, not support@elsewhere.test/,
    );
    const before = fake.sent.length;
    await expect(
      box.send({ to: ['a@b.test'], cc: [], subject: 's', text: 't', attachments: [] }),
    ).rejects.toThrow(/signed in as/);
    expect(fake.sent.length).toBe(before);
    // The right mailbox, in any letter case, is fine.
    await expect(
      new GmailMailbox(client(), 'SUPPORT@example.test', fake.address).fetchNew(1, ago(1)),
    ).resolves.toBeDefined();
  });

  it('keeps text on both sides of a picture, and keeps a photo that has no Content-ID as a file', async () => {
    const m = fake.deliver({ from: 'x@c.test', subject: 'apple', text: 'x', date: ago(1) });
    const part = (type: string, text: string) => ({
      mimeType: type,
      filename: '',
      headers: [],
      body: { size: text.length, data: Buffer.from(text).toString('base64url') },
    });
    m.payload = {
      mimeType: 'multipart/mixed',
      headers: m.headers,
      parts: [
        part('text/plain', 'Before the photo'),
        {
          mimeType: 'image/jpeg',
          filename: 'IMG_1.jpg',
          headers: [{ name: 'Content-Disposition', value: 'inline; filename="IMG_1.jpg"' }],
          body: { size: 3, data: Buffer.from('JPG').toString('base64url') },
        },
        part('text/plain', 'After the photo'),
      ],
    };
    const mail = (await mailbox().fetchNew(100, ago(2))).find((x) => x.providerId === m.id)!;
    expect(mail.text).toBe('Before the photo\nAfter the photo');
    expect(mail.attachments.map((a) => [a.name, a.inline])).toEqual([['IMG_1.jpg', false]]);
  });

  it('reads the wait from Gmail’s message, and does not call a daily limit a plain failure', async () => {
    const at = new Date(Date.now() + 90_000).toISOString();
    fake.failNext(403, {
      error: {
        code: 403,
        message: `User-rate limit exceeded. Retry after ${at}`,
        errors: [{ reason: 'rateLimitExceeded' }],
      },
    });
    const waited = await mailbox()
      .check()
      .catch((e: unknown) => e);
    expect(waited).toBeInstanceOf(MailThrottledError);
    expect((waited as MailThrottledError).retryAfterSeconds).toBeGreaterThan(80);
    expect((waited as MailThrottledError).retryAfterSeconds).toBeLessThanOrEqual(91);
    fake.failNext(403, {
      error: {
        code: 403,
        message: 'Daily Limit Exceeded',
        errors: [{ reason: 'dailyLimitExceeded' }],
      },
    });
    await expect(mailbox().check()).rejects.toBeInstanceOf(MailThrottledError);
  });

  it('asks for a fresh access token once when Google drops one early', async () => {
    const box = mailbox();
    await box.check();
    const before = fake.tokenRequests;
    fake.failNext(401, {
      error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' },
    });
    await expect(box.check()).resolves.toBeUndefined();
    expect(fake.tokenRequests - before).toBe(1);
    // Twice in a row is a real problem.
    fake.failNext(401, { error: { code: 401, message: 'Invalid Credentials' } }, {}, 2);
    await expect(box.check()).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it('folds long header lists and sends forwarded email as a plain file', async () => {
    const refs = Array.from({ length: 60 }, (_, i) => `<ref${i}@example.test>`);
    const { buildMime } = await import('./mime');
    const raw = buildMime({
      from: 'a@b.test',
      to: ['x@y.test'],
      cc: [],
      subject: 's',
      text: 't',
      attachments: [{ name: "it's.eml", contentType: 'message/rfc822', content: Buffer.from('x') }],
      messageId: '<m@b.test>',
      references: refs,
    });
    const head = raw.split('\r\n\r\n')[0]!;
    expect(Math.max(...head.split('\r\n').map((l) => l.length))).toBeLessThan(100);
    expect(head.replace(/\r\n /g, ' ')).toContain(`References: ${refs.join(' ')}`);
    expect(raw).toContain('Content-Type: application/octet-stream; name="it\'s.eml"');
    expect(raw).not.toContain('message/rfc822');
  });
});
