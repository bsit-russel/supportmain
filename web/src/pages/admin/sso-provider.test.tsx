import type { WizardView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SsoProviderSection } from '@/pages/setup-wizard/sections';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const view = (over: Partial<WizardView> = {}): WizardView =>
  ({
    steps: { site: 'done', mail: 'done', signin: 'done' },
    provider: 'microsoft',
    google: {
      clientId: 'app-1234567890.apps.googleusercontent.com',
      hasSecret: true,
      connectedAddress: null,
      connectedAt: null,
      redirectUri: 'https://desk.example.com/api/google-mail/callback',
    },
    dismissed: false,
    needsAttention: false,
    complete: true,
    site: { deskHost: 'desk.example.com' },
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
  }) as WizardView;

function renderSection(initial: WizardView) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/google/connect')) return json({ url: 'https://accounts.example/consent' });
      if (url.includes('/mail/settings')) return json({ enabled: false, mailboxAddress: null });
      return json(initial);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SsoProviderSection />
    </QueryClientProvider>,
  );
  return calls;
}

describe('Admin, SSO Provider', () => {
  it('shows only the chosen provider: Microsoft 365 by default', async () => {
    renderSection(view());
    expect(await screen.findByText('1. Make the app in Microsoft Entra')).toBeTruthy();
    expect(screen.queryByText('1. Make the app in Google Cloud')).toBeNull();
    expect((screen.getByLabelText('Microsoft 365') as HTMLInputElement).checked).toBe(true);
  });

  it('drafts the provider choice and saves it only from the floating Save bar', async () => {
    const user = userEvent.setup();
    const calls = renderSection(view());
    await screen.findByText('1. Make the app in Microsoft Entra');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await user.click(screen.getByLabelText('Google Workspace'));
    expect(calls.some((c) => c.url.endsWith('/mail-provider'))).toBe(false);
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect((screen.getByLabelText('Microsoft 365') as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByLabelText('Google Workspace'));
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/mail-provider'))?.body).toEqual({
        provider: 'google',
      }),
    );
  });

  it('shows Google Workspace when it is chosen, and says sign-in with Google is not built', async () => {
    renderSection(view({ provider: 'google' }));
    expect(await screen.findByText('1. Make the app in Google Cloud')).toBeTruthy();
    expect(screen.queryByText('1. Make the app in Microsoft Entra')).toBeNull();
    expect((screen.getByLabelText('Google Workspace') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/Signing in with Google is not built yet/)).toBeTruthy();
    // No mailbox switch here: that stays in Admin, Mail.
    expect(screen.queryByText('3. Switch on the support mailbox')).toBeNull();
  });

  it('holds Apply until the floating Save, never sends an empty secret, and blocks Connect until saved', async () => {
    const user = userEvent.setup();
    const calls = renderSection(view({ provider: 'google' }));
    const connect = (await screen.findByRole('button', { name: 'Connect' })) as HTMLButtonElement;
    expect(connect.disabled).toBe(false); // saved and unchanged
    await user.type(screen.getByLabelText('Client ID'), 'x');
    expect(connect.disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    // Locked in, but nothing is sent yet.
    expect(await screen.findByRole('button', { name: 'Applied, not saved' })).toBeTruthy();
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/google'))).toBe(false);
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/google'))).toBe(true),
    );
    expect(calls.find((c) => c.url.endsWith('/google'))!.body).toEqual({
      clientId: 'app-1234567890.apps.googleusercontent.comx',
    });
  });

  it('drops an applied block when Undo is pressed', async () => {
    const user = userEvent.setup();
    const calls = renderSection(view({ provider: 'google' }));
    await user.type(await screen.findByLabelText('Client ID'), 'x');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect((screen.getByLabelText('Client ID') as HTMLInputElement).value).toBe(
      'app-1234567890.apps.googleusercontent.com',
    );
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/google'))).toBe(false);
  });

  it('offers Reconnect, Test and Disconnect once connected, and shows the mailbox', async () => {
    const connected = view({ provider: 'google' });
    connected.google.connectedAddress = 'support@example.test';
    renderSection(connected);
    expect(await screen.findByText('Connected as support@example.test.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Test the sign-in' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect((screen.getByRole('button', { name: 'Disconnect' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('says how the Google sign-in ended when the browser comes back', async () => {
    window.history.pushState({}, '', '/settings/admin?tab=sso&google=denied');
    renderSection(view({ provider: 'google' }));
    expect(await screen.findByText(/Google was told no/)).toBeTruthy();
  });
});
