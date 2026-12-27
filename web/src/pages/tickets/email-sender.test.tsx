import type { TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmailSender } from './email-sender';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticket = (over: Partial<TicketView> = {}): TicketView =>
  ({
    id: 't1',
    reference: '261218-0001',
    subject: 'Printer',
    status: 'new',
    channel: 'email',
    kind: 'service',
    requester: {
      id: 'r1',
      email: 'new.person@stranger.test',
      displayName: 'New Person',
      company: null,
      vip: false,
    },
    cc: [{ email: 'boss@acme.test', displayName: 'The Boss' }],
    followUpOf: { id: 't0', reference: '261217-0004' },
    unknownSender: true,
    ...over,
  }) as TicketView;

function renderPanel(t: TicketView, canManageCustomers: boolean) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const body = url.includes('/generic-domains')
        ? { domains: ['gmail.com'], builtIn: [] }
        : url.includes('/customers')
          ? []
          : t;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EmailSender ticket={t} canWork canManageCustomers={canManageCustomers} canMarkSpam />
    </QueryClientProvider>,
  );
  return calls;
}

describe('EmailSender', () => {
  it('shows the copied people, the ticket it follows up, and offers to create the customer', async () => {
    const calls = renderPanel(ticket(), true);
    expect(screen.getByText('boss@acme.test')).toBeTruthy();
    expect(screen.getByRole('link', { name: '261217-0004' })).toBeTruthy();
    expect(screen.getByText(/is not a known customer yet/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Create customer/ }));
    await userEvent.type(screen.getByLabelText('Company name'), 'Stranger Co');
    await userEvent.click(screen.getByLabelText(/Everyone who writes from @stranger.test/));
    await userEvent.click(screen.getAllByRole('button', { name: 'Create customer' }).at(-1)!);
    expect(calls.at(-1)).toEqual({
      url: '/api/tickets/261218-0001/customer',
      body: { companyName: 'Stranger Co', addDomain: true },
    });
  });

  it('offers to add the sender to an existing customer', async () => {
    renderPanel(ticket(), true);
    await userEvent.click(screen.getByRole('button', { name: /Add to existing customer/ }));
    expect(screen.getByText(/Adds .* as a contact of the customer you pick/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Add to customer' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('names the field "Company or user" and offers no domain for a webmail sender', async () => {
    renderPanel(
      ticket({
        requester: {
          id: 'r1',
          email: 'free@gmail.com',
          displayName: 'Free Lancer',
          company: null,
          vip: false,
        },
      } as Partial<TicketView>),
      true,
    );
    await userEvent.click(screen.getByRole('button', { name: /Create customer/ }));
    expect(await screen.findByLabelText(/Company or user/)).toBeTruthy();
    expect(screen.queryByLabelText(/Everyone who writes from/)).toBeNull();
  });

  it('does not offer to create a customer to someone who cannot manage customers', () => {
    renderPanel(ticket(), false);
    expect(screen.getByText(/Ask someone who manages customers/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create customer/ })).toBeNull();
  });

  it('asks before marking as spam', async () => {
    const calls = renderPanel(ticket({ unknownSender: false }), false);
    await userEvent.click(screen.getByRole('button', { name: /Mark as spam/ }));
    expect(calls).toHaveLength(0);
    expect(screen.getByText(/new.person@stranger.test is blocked/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, block and cancel' }));
    expect(calls[0]!.url).toBe('/api/tickets/261218-0001/spam');
  });

  it('shows nothing for an ordinary ticket', () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <EmailSender
          ticket={ticket({ channel: 'agent', cc: [], followUpOf: null, unknownSender: false })}
          canWork
          canManageCustomers
          canMarkSpam
        />
      </QueryClientProvider>,
    );
    expect(container.textContent).toBe('');
  });

  it('hides Mark as spam from people the settings do not allow', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EmailSender ticket={ticket()} canWork canManageCustomers canMarkSpam={false} />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole('button', { name: /Mark as spam/ })).toBeNull();
  });
});
