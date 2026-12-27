import type { TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PeekButton, PeekPanel, PeekProvider } from './peek';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticket = {
  id: 't1',
  reference: '261223-0001',
  subject: 'Printer jams',
  kind: 'service',
  status: 'open',
  priority: 'high',
  requester: { id: 'r', email: 'pat@acme.test', displayName: 'Pat', company: null, vip: false },
  company: { id: 'c', name: 'Acme' },
  assignee: { id: 'u', displayName: 'Anika' },
  team: null,
  tags: [],
  sla: null,
  cc: [],
  contacts: [],
  followUpOf: null,
  mergedInto: null,
} as unknown as TicketView;

function renderPanel(onClose = vi.fn()) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = String(url).includes('/messages') ? [] : ticket;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PeekPanel reference={ticket.reference} labels={new Map()} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

describe('ticket peek', () => {
  it('shows the ticket read-only, with no reply box, and closes with Escape', async () => {
    const onClose = renderPanel();
    expect(await screen.findByText('Printer jams')).toBeTruthy();
    expect(screen.getByText('Anika')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Open full ticket/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Send/ })).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('has an eye button that asks the list to peek, and none outside a list', async () => {
    const peek = vi.fn();
    render(
      <PeekProvider value={peek}>
        <PeekButton ticket={ticket} />
      </PeekProvider>,
    );
    await userEvent.click(screen.getByLabelText(/Peek at ticket/));
    expect(peek).toHaveBeenCalledWith('261223-0001');
    cleanup();
    render(<PeekButton ticket={ticket} />);
    expect(screen.queryByLabelText(/Peek at ticket/)).toBeNull();
  });
});
