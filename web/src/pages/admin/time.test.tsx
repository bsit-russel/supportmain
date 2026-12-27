import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeTab } from './time';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('Admin, Time', () => {
  it('sends the new state when the South African holidays switch is turned off', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/access/me')) {
          return json({ globalAdmin: true, nodes: {} });
        }
        if (url.includes('/timesheets/holidays/za')) {
          puts.push(JSON.parse(String(init?.body)));
          return new Response(null, { status: 204 });
        }
        if (url.includes('/timesheets/holidays')) return json({ zaHolidays: true, holidays: [] });
        return json({
          roundingMinutes: 15,
          zaHolidays: true,
          groups: [
            { key: 'business', label: 'Business hours', pay: 1, bill: 1 },
            { key: 'afterHours', label: 'After hours', pay: 1.5, bill: 1.5 },
            { key: 'sundayHoliday', label: 'Sundays and public holidays', pay: 2, bill: 2 },
          ],
        });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TimeTab />
      </QueryClientProvider>,
    );
    const toggle = await screen.findByRole('switch', { name: /South African public holidays/ });
    await userEvent.click(toggle);
    await waitFor(() => expect(puts).toEqual([{ enabled: false }]));
  });
});
