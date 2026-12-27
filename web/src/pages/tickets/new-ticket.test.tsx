import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewTicketDialog } from './new-ticket';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A coordinator of one department, and a C-level person who sits in no team. */
function show(sites: unknown[] = []) {
  const posted: unknown[] = [];
  const booked: unknown[] = [];
  const answers: Record<string, unknown> = {
    '/access/me': {
      globalAdmin: false,
      cLevel: false,
      coordinator: true,
      nodes: { desk: ['tickets.assign', 'tickets.work'] },
    },
    '/tree': [{ id: 'desk', parentId: null, name: 'Service Desk', kind: 'team' }],
    '/assignable-people': [{ id: 'boss', displayName: 'Bea Boss', teamId: null, title: 'C-level' }],
    '/ticket-types': [{ id: 'q', name: 'Question', project: false }],
    '/teams/desk/agents': [],
    '/customers/site-options': sites,
    '/customers/suggestions': [],
    '/customers/lookup': { contact: null, company: null },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace(/^\/api/, '').split('?')[0]!;
      if (path === '/tickets' && init?.method === 'POST')
        posted.push(JSON.parse(String(init.body)));
      if (path.endsWith('/assign')) booked.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify(answers[path] ?? { reference: 'T-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NewTicketDialog onClose={() => undefined} stay />
    </QueryClientProvider>,
  );
  return { posted, booked };
}

async function find(user: ReturnType<typeof userEvent.setup>, text: string, name: RegExp) {
  await user.type(screen.getByRole('combobox', { name: 'Find a person or team' }), text);
  await user.click(await screen.findByRole('option', { name }));
}

describe('finding who to assign a new ticket to', () => {
  it('keeps a person with no team when a team is chosen afterwards', async () => {
    const { posted } = show();
    const user = userEvent.setup();
    await screen.findByRole('option', { name: 'Question' });
    await user.type(screen.getByLabelText('Subject'), 'Printer');
    await user.selectOptions(screen.getByLabelText('Type'), 'q');
    await user.type(screen.getByLabelText('Requester’s email address'), 'pat@customer.test');
    await find(user, 'Bea', /Bea Boss/);
    expect((screen.getByLabelText('Team') as HTMLSelectElement).value).toBe('pool');
    await find(user, 'Serv', /Service Desk *Team/);
    // A chosen person can be booked there and then, as on the ticket itself.
    expect(screen.getByLabelText('Start')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ teamNodeId: 'desk', assigneeUserId: 'boss' });
  });

  it('books an on-site visit with a reminder, at the site chosen on the form', async () => {
    const { posted, booked } = show([
      { id: 's1', name: 'Head office', address: '1 Main Rd', forRequester: true },
      { id: 's2', name: 'Branch', address: '2 Main Rd', forRequester: false },
    ]);
    const user = userEvent.setup();
    await screen.findByRole('option', { name: 'Question' });
    await user.type(screen.getByLabelText('Subject'), 'Printer');
    await user.selectOptions(screen.getByLabelText('Type'), 'q');
    await user.type(screen.getByLabelText('Requester’s email address'), 'pat@customer.test');
    // The requester's only site fills in; another can be chosen.
    const site = (await screen.findByLabelText('Site (optional)')) as HTMLSelectElement;
    expect(site.value).toBe('s1');
    await user.selectOptions(site, 's2');
    await find(user, 'Bea', /Bea Boss/);
    // The extras wait for a time.
    expect(screen.queryByLabelText(/On-site visit/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Scheduled day'), { target: { value: '2027-01-05' } });
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '10:00' } });
    await user.click(screen.getByLabelText('On-site visit at Branch'));
    const reminder = screen.getByLabelText('Reminder') as HTMLSelectElement;
    expect(reminder.value).toBe('15');
    await user.selectOptions(reminder, '');
    await user.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() => expect(booked).toHaveLength(1));
    expect(posted[0]).toMatchObject({ siteId: 's2' });
    expect(booked[0]).toMatchObject({ schedule: { onSite: true, remindMinutes: null } });
  });
});
