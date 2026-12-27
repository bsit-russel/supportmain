import type { AgreementView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageSave } from '@/components/page-save';
import { Agreement } from './agreement';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const base: AgreementView = {
  type: 'block_hours',
  hourlyRateCents: 60000,
  rateChanges: [],
  blockValidityMonths: 1,
  monthlyMinutes: null,
  monthlyFrom: null,
  expiredMinutes: 0,
  blocks: [
    {
      id: 'b1',
      minutes: 600,
      purchasedOn: '2026-12-01',
      note: null,
      expiresOn: '2026-12-31',
      leftMinutes: 60,
      expired: false,
      automatic: false,
    },
  ],
  purchasedMinutes: 600,
  usedMinutes: 540,
  leftMinutes: 60,
  status: 'low',
};

describe('Customer agreement', () => {
  it('shows the block balance with a low warning, and saves the type and rate in cents', async () => {
    const puts: unknown[] = [];
    const posts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          puts.push(JSON.parse(String(init.body)));
          return json({ ...base, type: 'managed', hourlyRateCents: 55050 });
        }
        if (init?.method === 'POST') {
          posts.push(JSON.parse(String(init.body)));
          return json(base, 201);
        }
        return json(base);
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PageSave>
          <Agreement companyId="c1" />
        </PageSave>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: /Support agreement/ }));
    expect(await screen.findByText(/running low/)).toBeTruthy();
    expect(screen.getByText(/valid to 2026-12-31/)).toBeTruthy();
    expect(screen.getByLabelText('Hourly rate')).toHaveProperty('value', '600.00');

    await userEvent.type(screen.getByLabelText('Hours bought'), '2,5');
    await userEvent.click(screen.getByRole('button', { name: /Block/ }));
    await waitFor(() => expect(posts).toMatchObject([{ minutes: 150, note: null }]));

    await userEvent.selectOptions(screen.getByLabelText('Agreement type'), 'managed');
    const rate = screen.getByLabelText('Hourly rate');
    await userEvent.clear(rate);
    await userEvent.type(rate, '550,50');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(puts).toEqual([
        {
          type: 'managed',
          hourlyRateCents: 55050,
          blockValidityMonths: 1,
          monthlyMinutes: null,
          monthlyFrom: null,
        },
      ]),
    );
  });
});
