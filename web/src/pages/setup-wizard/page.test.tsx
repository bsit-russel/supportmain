import type { WizardView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SetupTab } from './page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const view = (over: Partial<WizardView> = {}): WizardView => ({
  steps: { site: 'open', mail: 'open', signin: 'open' },
  provider: 'microsoft',
  google: {
    clientId: '',
    hasSecret: false,
    connectedAddress: null,
    connectedAt: null,
    redirectUri: 'https://desk.example.com/api/google-mail/callback',
  },
  dismissed: false,
  needsAttention: true,
  complete: false,
  site: {
    deskHost: 'desk.example.com',
    portalHost: 'help.example.com',
    kbHost: 'kb.example.com',
    tlsMode: 'internal',
    dnsProvider: null,
    hasDnsToken: false,
    certificate: null,
    canApply: true,
    appliedAt: null,
    lastError: null,
    pendingApply: false,
  },
  microsoft: {
    tenantId: '',
    clientId: '',
    hasSecret: false,
    signInEnabled: false,
    source: 'none',
    redirectUri: 'https://desk.example.com/api/auth/microsoft/callback',
  },
  mail: { enabled: false, mailboxAddress: null },
  ...over,
});

function renderWizard(initial = view()) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/mail/settings')) {
        return json({ enabled: false, mailboxAddress: null, autoReply: {}, closingNotes: {} });
      }
      return json(initial);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SetupTab />
    </QueryClientProvider>,
  );
  return calls;
}

describe('Admin, Setup wizard', () => {
  it('lists the four steps and opens on the site address', async () => {
    renderWizard();
    expect(
      await screen.findByRole('heading', { name: 'Site address and certificates' }),
    ).toBeTruthy();
    for (const title of ['Mail (Microsoft 365 or Google Workspace)', 'Sign in with Microsoft']) {
      expect(screen.getByRole('button', { name: (name) => name.includes(title) })).toBeTruthy();
    }
    expect((screen.getByLabelText('Agent desk (this site)') as HTMLInputElement).value).toBe(
      'desk.example.com',
    );
  });

  it('asks for the DNS token only for the DNS challenge, and saves what was chosen', async () => {
    const user = userEvent.setup();
    const calls = renderWizard();
    await screen.findByLabelText('Agent desk (this site)');
    expect(screen.queryByLabelText('Cloudflare API token')).toBeNull();
    await user.click(screen.getByLabelText(/Automatic certificates through a DNS challenge/));
    await user.type(
      screen.getByLabelText('Cloudflare API token'),
      'abcdefghijklmnopqrstuvwxyz0123',
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({
      deskHost: 'desk.example.com',
      portalHost: 'help.example.com',
      kbHost: 'kb.example.com',
      tlsMode: 'dns',
      dnsProvider: 'cloudflare',
      dnsToken: 'abcdefghijklmnopqrstuvwxyz0123',
    });
  });

  it('only offers to apply after saving, and shows how when the server cannot', async () => {
    const view2 = view();
    view2.site.canApply = false;
    renderWizard(view2);
    await screen.findByLabelText('Agent desk (this site)');
    expect(
      (screen.getByRole('button', { name: 'Apply to the web server' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByText(/DESK_HOST=desk.example.com/)).toBeTruthy();
  });

  it('writes the PowerShell commands with the typed values and the mailbox’s address', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(
      await screen.findByRole('button', { name: /Mail \(Microsoft 365 or Google Workspace\)/ }),
    );
    await user.type(await screen.findByLabelText('Application (client) ID'), 'client-guid');
    await user.type(screen.getByLabelText(/Shared mailbox address/), 'help@desk.test');
    const script = screen.getByLabelText('PowerShell commands');
    expect(script.textContent).toContain('$AppId    = "client-guid"');
    expect(script.textContent).toContain('$Mailbox  = "help@desk.test"');
    expect(script.textContent).toContain('Application Mail.ReadWrite');
  });

  it('remembers the chosen mail provider on the server', async () => {
    const user = userEvent.setup();
    const calls = renderWizard();
    await user.click(await screen.findByRole('button', { name: /Mail \(Microsoft 365 or Google/ }));
    await user.click(screen.getByLabelText('Google Workspace'));
    await waitFor(() => expect(calls.some((c) => c.url.includes('/mail-provider'))).toBe(true));
    expect(calls.find((c) => c.url.includes('/mail-provider'))).toMatchObject({
      method: 'PUT',
      body: { provider: 'google' },
    });
  });

  it('shows the Google Workspace steps, with the redirect address, when Google is chosen', async () => {
    const user = userEvent.setup();
    renderWizard(view({ provider: 'google' }));
    await user.click(await screen.findByRole('button', { name: /Mail \(Microsoft 365 or Google/ }));
    expect(await screen.findByText('1. Make the app in Google Cloud')).toBeTruthy();
    expect(screen.getByLabelText('Redirect address').textContent).toBe(
      'https://desk.example.com/api/google-mail/callback',
    );
    // Connecting needs the app saved first.
    expect((screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByLabelText('Application (client) ID')).toBeNull();
  });
});
