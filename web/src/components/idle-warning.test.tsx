import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdleWarning } from './idle-warning';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mockFetch(idle: () => Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    if (key === 'GET /api/auth/idle') return idle();
    if (key === 'POST /api/auth/activity') return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${key}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function renderWarning(idleMinutes: number) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <IdleWarning idleMinutes={idleMinutes} />
    </QueryClientProvider>,
  );
  return invalidate;
}

const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe('IdleWarning', () => {
  it('warns a minute before, and staying signed in counts as activity', async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(() => json(200, { secondsLeft: 45 }));
    renderWarning(1);
    await wait(5_000);
    const dialog = screen.getByRole('dialog', { name: 'Are you still there?' });
    expect(dialog.textContent).toMatch(/signed out in 45 seconds/);
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    await wait(0);
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/auth/activity')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays quiet while there is plenty of time left (activity in another tab)', async () => {
    vi.useFakeTimers();
    mockFetch(() => json(200, { secondsLeft: 600 }));
    renderWarning(1);
    await wait(5_000);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the sign-in page once the server has signed the session out', async () => {
    vi.useFakeTimers();
    mockFetch(() => json(401, { code: 'signed_out_idle', message: 'Signed out' }));
    const invalidate = renderWarning(1);
    await wait(5_000);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['me'] });
  });

  it('asks nothing while the time is far off', async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(() => json(200, { secondsLeft: 1800 }));
    renderWarning(30);
    await wait(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
