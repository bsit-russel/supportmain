import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';

const user = { id: 'u1', email: 'ada@example.com', displayName: 'Ada Admin' };
const company = {
  id: 'c1',
  name: 'Acme',
  notes: null,
  archived: false,
  domains: [{ id: 'd1', domain: 'acme.co.za' }],
  contacts: [
    {
      id: 'p1',
      email: 'alice@acme.co.za',
      displayName: 'Alice',
      phone: null,
      vip: true,
      siteIds: ['s1'],
    },
    { id: 'p2', email: 'bob@acme.co.za', displayName: null, phone: null, vip: false, siteIds: [] },
  ],
  sites: [
    {
      id: 's1',
      name: 'Head office',
      address: '1 Main Road',
      notes: null,
      archived: false,
      contacts: [{ id: 'p1', email: 'alice@acme.co.za', displayName: 'Alice' }],
    },
  ],
};

function mock(permissions: string[]) {
  const sent: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = url.split('?')[0]!;
      let body: unknown = null;
      let status = 200;
      if (path === '/api/setup') body = { needed: false };
      else if (path === '/api/auth/me') body = { user, mfa: 'verified' };
      else if (path === '/api/access/me')
        body = {
          globalAdmin: false,
          manageCustomers: permissions.includes('customers.manage'),
          nodes: { n1: permissions },
        };
      else if (path === '/api/customers' && method === 'GET') {
        body = [
          {
            id: 'c1',
            name: 'Acme',
            domains: ['acme.co.za'],
            contactCount: 2,
            vipCount: 1,
            siteCount: 1,
            archived: false,
          },
        ];
      } else if (path === '/api/customers/c1' && method === 'GET') body = company;
      else {
        sent.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : null });
        status = 204;
      }
      return new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return sent;
}

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState(null, '', '/');
});

describe('customers screen', () => {
  it('lets people who can manage customers add a company and mark a VIP', async () => {
    const sent = mock(['tickets.work', 'customers.manage']);
    window.history.pushState(null, '', '/customers');
    render(<App />);
    expect(await screen.findByRole('button', { name: /New company/ })).toBeTruthy();
    const row = await screen.findByRole('link', { name: /Acme/ });
    expect(row.textContent).toContain('acme.co.za');
    expect(row.textContent).toContain('2 contacts');

    await userEvent.click(row);
    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeTruthy();
    const contacts = screen.getByRole('list', { name: 'Contacts' });
    expect(within(contacts).getAllByLabelText('VIP')).toHaveLength(1);
    await userEvent.click(within(contacts).getByRole('button', { name: 'Mark VIP' }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        method: 'PATCH',
        url: '/api/customers/contacts/p2',
        body: { vip: true },
      }),
    );

    const sites = screen.getByRole('list', { name: 'Sites' });
    expect(sites.textContent).toContain('Head office');
    expect(sites.textContent).toContain('1 Main Road');
    await userEvent.click(screen.getByRole('button', { name: /New site/ }));
    await userEvent.type(screen.getByLabelText('Site name'), 'Branch');
    await userEvent.type(screen.getByLabelText('Address'), '2 Side Street');
    await userEvent.click(screen.getByLabelText(/Bob|bob@acme/));
    await userEvent.click(screen.getByRole('button', { name: 'Add site' }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        method: 'POST',
        url: '/api/customers/c1/sites',
        body: { name: 'Branch', address: '2 Side Street', notes: null, contactIds: ['p2'] },
      }),
    );

    await userEvent.type(screen.getByLabelText('New email domain'), 'https://www.Acme.com/');
    await userEvent.click(screen.getByRole('button', { name: 'Add domain' }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        method: 'POST',
        url: '/api/customers/c1/domains',
        body: { domain: 'https://www.Acme.com/' },
      }),
    );
  });

  it('shows the same screen read-only to people who cannot manage customers', async () => {
    mock(['tickets.work']);
    window.history.pushState(null, '', '/customers/c1');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeTruthy();
    expect(screen.getAllByLabelText('VIP')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Mark VIP' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
    expect(screen.queryByLabelText('New email domain')).toBeNull();
    expect(screen.queryByRole('button', { name: /New contact/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /New site/ })).toBeNull();
    expect(screen.getByRole('list', { name: 'Sites' }).textContent).toContain('Head office');
  });
});
