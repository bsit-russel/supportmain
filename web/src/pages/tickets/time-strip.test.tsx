import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimeStrip, useTimeLog } from './time-strip';

function Strip() {
  const log = useTimeLog('t1', '261219-0001');
  return (
    <>
      <TimeStrip log={log} error={null} />
      <output data-testid="following">{String(log.following)}</output>
    </>
  );
}

const at = (iso: string) => new Date(iso);
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

beforeEach(() => {
  sessionStorage.clear();
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  vi.setSystemTime(at('2026-12-18T21:23:00'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ endedAt: null }))),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Strip />
    </QueryClientProvider>,
  );
}

describe('the Log time strip', () => {
  it('starts afresh when the page comes back after a night with the computer off', async () => {
    open();
    expect(field('Day').value).toBe('2026-12-18');
    expect(field('Start').value).toBe('21:23');
    // The PC is shut down: no beats at all until the next afternoon.
    await act(async () => {
      vi.setSystemTime(at('2026-12-19T17:25:00'));
      vi.advanceTimersByTime(5_000);
    });
    expect(field('Day').value).toBe('2026-12-19');
    expect(field('Start').value).toBe('17:25');
    expect(field('Duration').value).toBe('0:01');
    expect(screen.getByText(/left open for a long time/)).toBeTruthy();
  });

  it('keeps a shorter break in the span, for the person to trim', async () => {
    open();
    await act(async () => {
      vi.setSystemTime(at('2026-12-18T21:43:00'));
      vi.advanceTimersByTime(5_000);
    });
    // 20 minutes away is not a long gap: the start stays and the hint offers to trim it.
    expect(field('Start').value).toBe('21:23');
    expect(screen.queryByText(/left open for a long time/)).toBeNull();
    expect(screen.getByText(/when you were away/)).toBeTruthy();
  });

  it('sets Start to exactly now with Now, and End follows the Duration', async () => {
    vi.useRealTimers();
    sessionStorage.clear();
    open();
    await userEvent.clear(field('Start'));
    await userEvent.click(screen.getByRole('button', { name: 'Set Start to now' }));
    const now = new Date();
    const clock = (d: Date) =>
      `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    expect([clock(now), clock(new Date(now.getTime() - 60_000))]).toContain(field('Start').value);
    await userEvent.clear(field('Duration'));
    await userEvent.type(field('Duration'), '10');
    const end = new Date(now.getTime() + 10 * 60_000);
    expect([clock(end), clock(new Date(end.getTime() - 60_000))]).toContain(field('End').value);
    expect(screen.getByTestId('following').textContent).toBe('false');
  });

  it('Start Now leaves End empty until a Duration is given, so End is never in the future', async () => {
    vi.useRealTimers();
    sessionStorage.clear();
    open();
    await userEvent.click(screen.getByRole('button', { name: 'Set Start to now' }));
    expect(field('End').value).toBe('');
    expect(field('Duration').value).toBe('');
  });
});
