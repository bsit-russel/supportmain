import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsTab } from './settings';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const blank = {
  global_admin: null,
  c_level: null,
  executive: null,
  lead: null,
  team_lead: null,
  coordinator: null,
  member: null,
};

const visibilityRules = () => {
  const all = { see: true, open: true, edit: true };
  return Object.fromEntries(
    [...Object.keys(blank), 'service_work', 'project_work'].map((g) => [
      g,
      { service: all, project: all },
    ]),
  );
};

describe('SettingsTab', () => {
  it('sets a sign-out time per role, with blank meaning the default', async () => {
    let roles: Record<string, number | null> = { ...blank, global_admin: 10 };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('tree-settings')) {
        return new Response(JSON.stringify({ coordinatorTeamSize: 10 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('presence/settings')) {
        return new Response(JSON.stringify({ lunchMinutes: 60 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('colleagues')) {
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('admin/visibility')) {
        return new Response(
          JSON.stringify({
            rules: visibilityRules(),
            groups: [],
            teamAccess: [],
            customerGroups: [],
            spamGroups: [],
            financeViewGroups: [],
            financeEditGroups: [],
            people: [],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (url.includes('ticket-types')) {
        return new Response(JSON.stringify({ types: [], suggestions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (init?.method === 'PUT')
        roles = (JSON.parse(String(init.body)) as { roles: typeof roles }).roles;
      return new Response(JSON.stringify({ defaultMinutes: 30, roles }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsTab />
      </QueryClientProvider>,
    );
    const admins = await screen.findByLabelText('Super admins');
    expect((admins as HTMLInputElement).value).toBe('10');
    const members = screen.getAllByLabelText('Team members')[0]!;
    expect((members as HTMLInputElement).placeholder).toBe('30 (default)');
    // The floating bar only shows once something has changed.
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();

    await userEvent.type(members, '3');
    expect(screen.getByText('Use a whole number from 5 to 1,440 minutes.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(members, '5');
    await userEvent.clear(admins);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(roles).toEqual({ ...blank, member: 35 }));
    expect(roles).toEqual({ ...blank, member: 35 });
  });
});
