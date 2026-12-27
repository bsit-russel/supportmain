import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MoveNodeForm } from './teams';

const nodes = [
  { id: 'ms', parentId: null, kind: 'division', name: 'Managed Services' },
  { id: 'projects', parentId: null, kind: 'department', name: 'Projects' },
  { id: 'onboarding', parentId: 'projects', kind: 'team', name: 'Onboarding' },
] as const;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('MoveNodeForm', () => {
  it('moves a department under a division only after a five-second wait', async () => {
    const moves: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/tree' && !init?.method) {
          return new Response(JSON.stringify(nodes), { status: 200 });
        }
        if (url === '/api/admin/tree/projects/parent' && init?.method === 'PATCH') {
          moves.push(JSON.parse(String(init.body)));
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MoveNodeForm node={nodes[1]} />
      </QueryClientProvider>,
    );
    const select = await screen.findByLabelText('Move Projects');
    // Not inside itself, and not where it already is.
    await screen.findByRole('option', { name: /Under Managed Services/ });
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent?.trim())).toEqual(
      ['Choose where…', 'Under Managed Services (division)'],
    );

    vi.useFakeTimers();
    fireEvent.change(select, { target: { value: 'ms' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move…' }));
    expect(
      screen.getByText(/Move Projects and everything in it to Managed Services\?/),
    ).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'Move it (5)' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    for (let i = 0; i < 4; i++) act(() => void vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole('button', { name: 'Move it (1)' }));
    act(() => void vi.advanceTimersByTime(1000));
    expect(moves).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Move it' }));
    vi.useRealTimers();
    await vi.waitFor(() => expect(moves).toEqual([{ parentId: 'ms' }]));
  });
});
