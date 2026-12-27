import type { TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from './conversation';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticket = (over: Partial<TicketView> = {}): TicketView =>
  ({
    id: 't1',
    reference: '261218-0002',
    subject: 'Printer',
    status: 'new',
    channel: 'agent',
    kind: 'service',
    requester: {
      id: 'r1',
      email: 'pat@customer.test',
      displayName: 'Pat',
      company: null,
      vip: false,
    },
    cc: [],
    ...over,
  }) as TicketView;

function show(t: TicketView, emailOn: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = url.includes('reply-font') ? { stack: null, font: null, emailOn } : [];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Conversation ticket={t} />
    </QueryClientProvider>,
  );
}

describe('reply box email notice', () => {
  it('says the reply will be emailed when email is on', async () => {
    show(ticket(), true);
    expect(await screen.findByText(/will also be emailed to pat@customer.test/)).toBeTruthy();
  });

  it('warns clearly when email is switched off', async () => {
    show(ticket(), false);
    expect(await screen.findByText(/Email is not switched on/)).toBeTruthy();
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('warns when the ticket has no customer email', async () => {
    show(ticket({ requester: null }), true);
    expect(await screen.findByText(/no customer email address/)).toBeTruthy();
  });

  it('gives a project ticket one Project note box: no tabs, no reply, no orange', async () => {
    show(ticket({ kind: 'project' }), true);
    expect(await screen.findByLabelText('Project note')).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByLabelText('Public reply')).toBeNull();
    expect(screen.queryByText(/emailed/)).toBeNull();
    expect(screen.getByLabelText('Project note').className).not.toMatch(/amber/);
  });
});
