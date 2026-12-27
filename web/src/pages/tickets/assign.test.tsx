import type { TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssignForm } from './assign';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('reassigning a ticket held by someone with no team', () => {
  it('keeps them on it unless they are removed', async () => {
    const posted: unknown[] = [];
    const answers: Record<string, unknown> = {
      '/access/me': { globalAdmin: false, cLevel: false, coordinator: false, nodes: {} },
      '/tree': [],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') posted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(answers[url.replace(/^\/api/, '')] ?? {}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const ticket = {
      reference: 'T-1',
      team: null,
      assignee: { id: 'boss', displayName: 'Bea Boss' },
      scheduledStart: null,
      scheduledEnd: null,
    } as TicketView;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AssignForm ticket={ticket} onDone={() => undefined} />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    expect(screen.getByText(/To Bea Boss, with no team/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ teamNodeId: null, assigneeUserId: 'boss' });
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toMatchObject({ assigneeUserId: null });
  });
});
