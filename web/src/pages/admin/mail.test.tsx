import type { MailSettingsView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MailTab } from './mail';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const view = (over: Partial<MailSettingsView> = {}): MailSettingsView => ({
  serverConfigured: true,
  provider: 'microsoft',
  enabled: false,
  mailboxAddress: null,
  defaultTypeId: null,
  signature: null,
  replyFontId: null,
  fonts: [],
  autoReply: { enabled: false, subject: '', body: '' },
  closingNotes: {
    resolved: '',
    feedbackUrl: '',
    noResponse: { enabled: false, subject: '', body: '' },
  },
  closingPlaceholders: ['ticket', 'customer', 'subject', 'agent', 'feedback_link'],
  status: { lastCheckedAt: null, failingSince: null, lastError: null },
  blocks: [],
  placeholders: ['ticket', 'customer', 'subject', 'agent'],
  ...over,
});

function renderTab(initial: MailSettingsView) {
  const puts: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('ticket-types')) return json([{ id: 't1', name: 'Question' }]);
      if (url.includes('canned-responses')) return json([]);
      if (url.includes('generic-domains')) {
        if (init?.method === 'PUT') {
          puts.push(JSON.parse(String(init.body)));
          return json({ domains: ['gmail.com', 'smallmail.test'], builtIn: ['gmail.com'] });
        }
        return json({
          domains: ['gmail.com', 'hotmail.com'],
          builtIn: ['gmail.com', 'hotmail.com'],
        });
      }
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        return json(view({ enabled: true, mailboxAddress: 'help@desk.test' }));
      }
      return json(initial);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MailTab />
    </QueryClientProvider>,
  );
  return puts;
}

describe('Admin, Mail', () => {
  it('starts switched off with no address, and needs an address before it can be switched on', async () => {
    const puts = renderTab(view());
    const address = (await screen.findByLabelText(/Shared mailbox address/)) as HTMLInputElement;
    expect(address.value).toBe('');
    // Nothing has changed yet, so the floating Save bar is not there.
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await userEvent.click(screen.getByLabelText('Email to ticket is on'));
    expect(screen.getByText('Enter the mailbox address first.')).toBeTruthy();
    const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    await userEvent.type(address, 'help@desk.test');
    expect(save().disabled).toBe(false);
    await userEvent.click(save());
    expect(puts).toEqual([
      {
        enabled: true,
        mailboxAddress: 'help@desk.test',
        defaultTypeId: null,
        replyFontId: null,
        autoReply: { enabled: false, subject: '', body: '' },
        closingNotes: {
          resolved: '',
          feedbackUrl: '',
          noResponse: { enabled: false, subject: '', body: '' },
        },
      },
    ]);
  });

  it('warns when the server has no Microsoft 365 details', async () => {
    renderTab(view({ serverConfigured: false }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/does not have its Microsoft 365 app details/)).toBeTruthy();
  });

  it('shows when the mailbox is failing, and lists blocked senders', async () => {
    renderTab(
      view({
        enabled: true,
        mailboxAddress: 'help@desk.test',
        status: {
          lastCheckedAt: null,
          failingSince: new Date(Date.now() - 3600_000).toISOString(),
          lastError: 'Access denied',
        },
        blocks: [
          { id: 'b1', pattern: '@junk.test', reason: null, createdAt: '2026-12-18T10:00:00Z' },
        ],
      }),
    );
    expect(await screen.findByText(/Not working since .*Access denied/)).toBeTruthy();
    expect(screen.getByText('@junk.test')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unblock @junk.test' })).toBeTruthy();
  });

  it('imports the Closed - No Response message through Source, shows it cleaned, and saves it', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('ticket-types') || url.includes('canned-responses')) return json([]);
        if (url.includes('signature/clean')) {
          return json({ html: '<b>Cleaned</b> {{agent}}' });
        }
        if (init?.method === 'PUT') {
          puts.push(JSON.parse(String(init.body)));
          return json(view());
        }
        return json(view());
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MailTab />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Closing notes' }));
    await userEvent.click(screen.getByRole('button', { name: 'Source' }));
    await userEvent.type(
      screen.getByLabelText('Closed - No Response message HTML'),
      '<b>x</b><script>1</script>',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save source' }));
    const box = await screen.findByRole('textbox', { name: 'Closed - No Response message' });
    await vi.waitFor(() => expect(box.innerHTML).toBe('<b>Cleaned</b> {{agent}}'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(puts[0]).toMatchObject({
      closingNotes: { noResponse: { body: '<b>Cleaned</b> {{agent}}' } },
    });
    // The signature is edited from the organogram now, so this page never sends it.
    expect(puts[0]).not.toHaveProperty('signature');
  });

  it('will not upload a font until the licence box is ticked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('ticket-types') ||
        url.includes('canned-responses') ||
        url.endsWith('/fonts/recommended')
          ? json([])
          : json(view()),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MailTab />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Reply fonts' }));
    const upload = screen.getByRole('button', { name: /Upload font/ }) as HTMLButtonElement;
    expect(upload.disabled).toBe(true);
    await userEvent.upload(
      screen.getByLabelText(/Font file/),
      new File(['wOF2'], 'Aptos-Mono.woff2'),
    );
    expect((screen.getByLabelText('Font name') as HTMLInputElement).value).toBe('Aptos Mono');
    expect(upload.disabled).toBe(true);
    await userEvent.click(screen.getByLabelText(/I hold a licence/));
    expect(upload.disabled).toBe(false);
  });

  it('adds a recommended font with one click, and leaves an own upload’s licence empty', async () => {
    const posts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('ticket-types') || url.includes('canned-responses')) return json([]);
        if (url.endsWith('/mail/fonts/recommended')) {
          if (init?.method === 'POST') {
            posts.push(JSON.parse(String(init.body)));
            return json({ id: 'f9', name: 'Lato', style: 'sans', format: 'woff2' });
          }
          return json([
            { slug: 'lato', name: 'Lato', style: 'sans', added: false },
            { slug: 'inconsolata', name: 'Inconsolata', style: 'mono', added: true },
          ]);
        }
        return json(view());
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MailTab />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Reply fonts' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add Lato' }));
    expect(posts).toEqual([{ slug: 'lato' }]);
    expect(screen.queryByRole('button', { name: 'Add Inconsolata' })).toBeNull();
    expect(screen.getByText('Added')).toBeTruthy();
    const note = screen.getByLabelText(/Licence type, text or web address/) as HTMLTextAreaElement;
    expect(note.value).toBe('');
    expect(screen.getByText('Choose font file')).toBeTruthy();
  });

  it('filters the webmail list as you type, and adds or removes a domain', async () => {
    const puts = renderTab(view());
    const box = await screen.findByLabelText('Webmail domain');
    expect(await screen.findByText('hotmail.com')).toBeTruthy();
    await userEvent.type(box, 'gma');
    expect(screen.queryByText('hotmail.com')).toBeNull();
    expect(screen.getByText('gmail.com')).toBeTruthy();
    await userEvent.clear(box);
    await userEvent.type(box, '@SmallMail.test');
    await userEvent.click(screen.getByRole('button', { name: 'Add Domain' }));
    expect(puts).toContainEqual({ add: ['smallmail.test'] });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove gmail.com from the list' }),
    );
    expect(puts).toContainEqual({ remove: ['gmail.com'] });
  });
});

describe('Admin, Mail provider notice', () => {
  it('names Google Workspace when it is the chosen provider and not connected', async () => {
    renderTab(view({ serverConfigured: false, provider: 'google' }));
    expect(await screen.findByText(/Google Workspace is not connected yet/)).toBeTruthy();
  });
});
