import type { VisibilityRules } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VisibilitySettingsSection } from './visibility';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const all = { see: true, open: true, edit: true };
const groups = [
  'global_admin',
  'c_level',
  'executive',
  'lead',
  'team_lead',
  'coordinator',
  'member',
  'service_work',
  'project_work',
] as const;
const defaults = () =>
  Object.fromEntries(groups.map((g) => [g, { service: all, project: all }])) as VisibilityRules;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('VisibilitySettingsSection', () => {
  it('keeps see, open and change in step, and saves without the super admin row', async () => {
    let saved: { rules: Record<string, unknown> } | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          saved = JSON.parse(String(init.body)) as typeof saved;
        }
        return json({
          rules: defaults(),
          spamGroups: [],
          financeViewGroups: [],
          financeEditGroups: [],
          customerGroups: [],
          groups: [],
          teamAccess: [],
          people: [],
        });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <VisibilitySettingsSection />
      </QueryClientProvider>,
    );
    await screen.findByText('Visibility');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    const see = screen.getByLabelText('Team leads: See project tickets') as HTMLInputElement;
    await userEvent.click(see);
    // Unticking See also clears Open and Change for that kind, and only that kind.
    expect(
      (screen.getByLabelText('Team leads: Open project tickets') as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByLabelText('Team leads: Change project tickets') as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByLabelText('Team leads: See service tickets') as HTMLInputElement).checked,
    ).toBe(true);
    // Ticking Change brings back Open and See.
    await userEvent.click(screen.getByLabelText('Team leads: Change project tickets'));
    expect(see.checked).toBe(true);
    await userEvent.click(see);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(Object.keys(saved!.rules)).not.toContain('global_admin');
    expect(saved!.rules.team_lead).toEqual({
      service: all,
      project: { see: false, open: false, edit: false },
    });
  });

  it('lists access between teams, saves who manages customers, and takes old marks off', async () => {
    const calls: { url: string; method: string; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method) calls.push({ url, method: init.method, body: String(init.body) });
        return json({
          rules: defaults(),
          spamGroups: [],
          financeViewGroups: [],
          financeEditGroups: [],
          customerGroups: ['lead'],
          groups: [
            {
              id: 'n',
              name: 'Network',
              kind: 'team',
              parentId: null,
              service: null,
              project: true,
            },
            { id: 'd', name: 'Desk', kind: 'team', parentId: null, service: null, project: null },
          ],
          teamAccess: [{ nodeId: 'n', targetId: 'd', open: true, edit: false }],
          people: [{ id: 'u1', displayName: 'Old Mark' }],
        });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <VisibilitySettingsSection />
      </QueryClientProvider>,
    );
    const row = (await screen.findByRole('rowheader', { name: 'Network' })).closest('tr')!;
    expect(row.textContent).toBe('NetworkDeskYesYesNo');
    // The two switch rows only cover their own kind.
    expect(screen.queryByLabelText('Project work: See service tickets')).toBeNull();
    expect(screen.queryByLabelText('Service work: See project tickets')).toBeNull();
    expect(screen.getByLabelText('Project work: See project tickets')).toBeTruthy();

    const customers = screen
      .getByRole('heading', { name: 'Who may manage customers and sites' })
      .closest('.border-t') as HTMLElement;
    await userEvent.click(within(customers).getByLabelText('Team leads'));
    await userEvent.click(screen.getByLabelText('Remove Old Mark from project work'));
    expect(calls).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]!.url).toContain('/visibility/customers');
    expect(JSON.parse(calls[0]!.body)).toEqual({ groups: ['lead', 'team_lead'] });
    expect(calls[1]).toMatchObject({ method: 'DELETE' });
    expect(calls[1]!.url).toContain('/project-work/u1');
  });

  it('keeps Change inside See for agreements, and saves both lists together', async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') calls.push({ url, body: String(init.body) });
        return json({
          rules: defaults(),
          spamGroups: [],
          financeViewGroups: ['lead'],
          financeEditGroups: ['lead'],
          customerGroups: [],
          groups: [],
          teamAccess: [],
          people: [],
        });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <VisibilitySettingsSection />
      </QueryClientProvider>,
    );
    const seeLead = (await screen.findByLabelText('Managers: see agreements')) as HTMLInputElement;
    const changeLead = screen.getByLabelText('Managers: change agreements') as HTMLInputElement;
    expect(seeLead.checked && changeLead.checked).toBe(true);
    // Ticking Change for coordinators ticks See too.
    await userEvent.click(screen.getByLabelText('Coordinators: change agreements'));
    expect(
      (screen.getByLabelText('Coordinators: see agreements') as HTMLInputElement).checked,
    ).toBe(true);
    // Unticking See for managers clears their Change.
    await userEvent.click(seeLead);
    expect(changeLead.checked).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.url).toContain('/finance');
    expect(JSON.parse(calls[0]!.body)).toEqual({ view: ['coordinator'], edit: ['coordinator'] });
  });
});
