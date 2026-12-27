import { describe, expect, it, vi } from 'vitest';
import { GraphMailer, MailNotConfiguredError, UnconfiguredMailer } from './mailer';

const settings = {
  tenantId: '11111111-2222-3333-4444-555555555555',
  clientId: '66666666-7777-8888-9999-000000000000',
  clientSecret: 'shh',
  mailFrom: 'support@example.com',
};

function fakeFetch(sendStatus = 202) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes('/oauth2/v2.0/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    if (href.includes('/sendMail')) {
      return new Response(
        sendStatus === 202 ? null : JSON.stringify({ error: { code: 'ErrorAccessDenied' } }),
        { status: sendStatus },
      );
    }
    throw new Error(`unexpected ${href} ${init?.method}`);
  });
}

describe('GraphMailer', () => {
  it('sends as the support mailbox and reuses the access token', async () => {
    const fetchFn = fakeFetch();
    const mailer = new GraphMailer(settings, fetchFn as unknown as typeof fetch);
    await mailer.send({
      to: 'pat@example.com',
      subject: 'Hi',
      text: 'Hello',
      html: '<p>Hello</p>',
    });
    await mailer.send({ to: 'sam@example.com', subject: 'Hi', text: 'Hello' });
    const urls = fetchFn.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes('/token'))).toHaveLength(1);
    expect(urls[1]).toBe('https://graph.microsoft.com/v1.0/users/support%40example.com/sendMail');
    const first = JSON.parse(String(fetchFn.mock.calls[1]![1]!.body));
    expect(first.message.toRecipients[0].emailAddress.address).toBe('pat@example.com');
    expect(first.message.body).toEqual({ contentType: 'HTML', content: '<p>Hello</p>' });
    const second = JSON.parse(String(fetchFn.mock.calls[2]![1]!.body));
    expect(second.message.body).toEqual({ contentType: 'Text', content: 'Hello' });
  });

  it('reports a refused send clearly, without the secret', async () => {
    const mailer = new GraphMailer(settings, fakeFetch(403) as unknown as typeof fetch);
    const error = await mailer
      .send({ to: 'pat@example.com', subject: 'Hi', text: 'Hello' })
      .catch((e: Error) => e);
    expect(String(error)).toMatch(/403 ErrorAccessDenied/);
    expect(String(error)).not.toContain('shh');
  });
});

describe('UnconfiguredMailer', () => {
  it('fails with a clear message', async () => {
    await expect(new UnconfiguredMailer().send()).rejects.toBeInstanceOf(MailNotConfiguredError);
  });
});
