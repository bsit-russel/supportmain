import type { CannedResponseView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminPage } from '../admin/admin';
import { CannedResponses } from './page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const response = (id: string, title: string, shared: boolean): CannedResponseView =>
  ({ id, title, body: `${title} text`, shared, editable: true }) as CannedResponseView;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function stub(access: unknown) {
  const posts: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/access/me')) return json(access);
      if (url.endsWith('/canned-responses') && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return json(response('n', 'New', true));
      }
      if (url.endsWith('/canned-responses')) {
        return json([response('a', 'Shared one', true), response('b', 'Mine', false)]);
      }
      return json([]);
    }),
  );
  return posts;
}

const wrap = (node: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
);

describe('canned responses', () => {
  it('shows only the shared ones in Admin, Mail, and makes new ones shared', async () => {
    const posts = stub({ globalAdmin: true, nodes: {} });
    render(wrap(<CannedResponses scope="shared" />));
    expect(await screen.findByText('Shared one')).toBeTruthy();
    expect(screen.queryByText('Mine')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /New shared response/ }));
    await userEvent.type(screen.getByLabelText('Title'), 'Hello');
    await userEvent.type(screen.getByLabelText('Text'), 'Body');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(posts).toEqual([{ title: 'Hello', body: 'Body', shared: true }]));
  });

  it('shows only a person’s own in the personal list, and makes new ones personal', async () => {
    const posts = stub({ globalAdmin: false, nodes: {} });
    render(wrap(<CannedResponses scope="personal" />));
    expect(await screen.findByText('Mine')).toBeTruthy();
    expect(screen.queryByText('Shared one')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /New response/ }));
    await userEvent.type(screen.getByLabelText('Title'), 'Mine two');
    await userEvent.type(screen.getByLabelText('Text'), 'Body');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() =>
      expect(posts).toEqual([{ title: 'Mine two', body: 'Body', shared: false }]),
    );
  });

  it('gives someone who only manages responses just the Mail tab, limited to them', async () => {
    stub({ globalAdmin: false, nodes: { n1: ['responses.manage', 'tickets.work'] } });
    render(
      wrap(
        <AdminPage
          me={{ id: 'u', email: 'a@b.test', displayName: 'A', globalAdmin: false } as never}
        />,
      ),
    );
    expect(await screen.findByRole('tab', { name: 'Mail' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Departments and teams' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Settings' })).toBeNull();
    expect(await screen.findByText('Shared one')).toBeTruthy();
    expect(screen.queryByLabelText(/Shared mailbox address/)).toBeNull();
  });
});
