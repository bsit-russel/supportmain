import type { AccessSummary } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomePage } from './page';

vi.mock('@/pages/tickets/upcoming', () => ({
  UpcomingPanel: () => <p>Upcoming body</p>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const agent: AccessSummary = { globalAdmin: false, nodes: { team1: ['tickets.work'] } };
const admin: AccessSummary = { globalAdmin: true, coordinator: true, nodes: {} };

function setup(access: AccessSummary, widgets: unknown = null) {
  const calls: { url: string; method: string; body?: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined });
      if (url.endsWith('/access/me')) return json(access);
      if (url.endsWith('/home-layout')) {
        return json({
          widgets: init?.method === 'PUT' ? JSON.parse(String(init.body)).widgets : widgets,
        });
      }
      if (url.includes('/tickets/my-counts')) return json({ mine: 4, overdue: 1, awaiting: 2 });
      if (url.includes('/tickets/pool-count')) return json({ count: 3 });
      if (url.includes('/admin/audit')) {
        const entry = (id: string, action: string, at: string) => ({
          id,
          occurredAt: at,
          action,
          actor: { id: 'u', displayName: 'Ada Admin' },
          realActor: null,
          target: null,
          details: {},
          ipAddress: null,
        });
        // Three repeats close together, then sixteen different people's sign-ins.
        const repeats = ['2026-12-17T10:02:00Z', '2026-12-17T10:01:00Z', '2026-12-17T10:00:00Z'];
        return json({
          entries: [
            ...repeats.map((at, i) => entry(`r${i}`, 'ticket.viewed', at)),
            ...Array.from({ length: 20 }, (_, i) => ({
              ...entry(`s${i}`, 'sign_in.succeeded', `2026-12-16T0${i % 10}:00:00Z`),
              actor: { id: `p${i}`, displayName: `Person ${i}` },
            })),
          ],
          next: null,
        });
      }
      return json({ tickets: [], next: null });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <HomePage user={{ id: 'u', email: 'r@example.com', displayName: 'Alex G' }} />
    </QueryClientProvider>,
  );
  return calls;
}

describe('HomePage', () => {
  it('greets by first name and no longer shows the sign-in line', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 17, 8, 30) });
    setup(agent);
    expect(await screen.findByRole('heading', { name: 'Good morning Alex!' })).toBeTruthy();
    expect(screen.queryByText(/signed in as/i)).toBeNull();
  });

  it('offers each person only the widgets their access allows', async () => {
    setup(agent);
    expect(await screen.findByRole('region', { name: 'Upcoming' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'My ticket counts' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Audit log' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Unassigned pool' })).toBeNull();
  });

  it('folds repeats in the audit widget and shows at most 20 lines', async () => {
    setup(admin);
    const widget = await screen.findByRole('region', { name: 'Audit log' });
    await within(widget).findByText('×3');
    expect(within(widget).getAllByRole('listitem')).toHaveLength(20);
    expect(within(widget).getByRole('button', { name: 'Open the full audit log' })).toBeTruthy();
  });

  it('gives admins the audit log and the pool', async () => {
    setup(admin);
    expect(await screen.findByRole('region', { name: 'Audit log' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Unassigned pool' })).toBeTruthy();
  });

  it('shows a saved layout in its saved order, dropping what the person cannot use', async () => {
    setup(agent, [
      { id: 'audit', w: 3, h: 2 },
      { id: 'ticket-counts', w: 2, h: 1 },
      { id: 'upcoming', w: 2, h: 2 },
    ]);
    await screen.findByRole('region', { name: 'Upcoming' });
    const names = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(names).toEqual(['My ticket counts', 'Upcoming']);
  });

  it('only changes in edit mode, and saves the edited layout on the profile', async () => {
    const user = userEvent.setup();
    const calls = setup(agent);
    await screen.findByRole('region', { name: 'Upcoming' });
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Edit layout' }));
    await user.click(screen.getByRole('button', { name: 'Remove My ticket counts' }));
    expect(screen.queryByRole('region', { name: 'My ticket counts' })).toBeNull();
    // Nothing is sent until Save.
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Save layout' }));

    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT')!;
    const widgets = JSON.parse(put.body!).widgets as { id: string }[];
    expect(widgets.map((w) => w.id)).toEqual(['upcoming', 'my-tickets']);
    expect(await screen.findByRole('button', { name: 'Edit layout' })).toBeTruthy();
  });

  it('adds a widget back, resizes it with the arrow keys and cancels without saving', async () => {
    const user = userEvent.setup();
    const calls = setup(agent, [{ id: 'my-tickets', w: 2, h: 1 }]);
    await screen.findByRole('region', { name: 'My open tickets' });
    await user.click(screen.getByRole('button', { name: 'Edit layout' }));
    await user.click(screen.getByRole('button', { name: /Add/ }));
    await user.click(screen.getByRole('menuitem', { name: 'My ticket counts' }));
    const counts = screen.getByRole('region', { name: 'My ticket counts' });
    // A one-block widget has nothing to resize.
    expect(within(counts).queryByRole('button', { name: /Resize/ })).toBeNull();
    const mine = screen.getByRole('region', { name: 'My open tickets' });
    const handle = within(mine).getByRole('button', { name: /Resize My open tickets: 2 by 1/ });
    handle.focus();
    await user.keyboard('{ArrowDown}{ArrowRight}');
    expect(
      within(mine).getByRole('button', { name: /Resize My open tickets: 3 by 2/ }),
    ).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'My ticket counts' })).toBeNull();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('shows a snap outline while resizing and only resizes on drop', async () => {
    // A 1080p-sized page, so six columns fit.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1700);
    setup(agent, [{ id: 'my-tickets', w: 2, h: 2 }]);
    const counts = await screen.findByRole('region', { name: 'My open tickets' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
    const handle = within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ });
    expect(screen.queryByTestId('snap-outline')).toBeNull();
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    expect(screen.getByTestId('snap-outline')).toBeTruthy();
    // Drag one block right and one down: 278px and 264px.
    fireEvent.pointerMove(handle, { clientX: 100 + 278, clientY: 100 + 264 });
    const outline = screen.getByTestId('snap-outline');
    expect(outline.style.width).toBe('826px');
    expect(outline.style.height).toBe('784px');
    // The widget itself has not changed yet.
    expect(
      within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ }),
    ).toBeTruthy();
    fireEvent.pointerUp(handle);
    expect(screen.queryByTestId('snap-outline')).toBeNull();
    expect(
      within(counts).getByRole('button', { name: /Resize My open tickets: 3 by 3/ }),
    ).toBeTruthy();
  });

  it('ignores the arrow keys while the mouse is resizing', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1700);
    setup(agent, [{ id: 'my-tickets', w: 2, h: 2 }]);
    const counts = await screen.findByRole('region', { name: 'My open tickets' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
    const handle = within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ });
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(handle, { clientX: 100 + 278, clientY: 100 });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.pointerUp(handle);
    // The mouse's size (3 by 1) wins; the arrow key did nothing.
    expect(
      within(counts).getByRole('button', { name: /Resize My open tickets: 3 by 2/ }),
    ).toBeTruthy();
  });

  it('cancels a resize in progress when the window changes the number of columns', async () => {
    let width = 1700;
    let notify: () => void = () => {};
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    setup(agent, [{ id: 'my-tickets', w: 2, h: 2 }]);
    const counts = await screen.findByRole('region', { name: 'My open tickets' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
    const handle = within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ });
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(handle, { clientX: 100 + 278, clientY: 100 });
    expect(screen.getByTestId('snap-outline')).toBeTruthy();
    // The window gets narrower: six columns become four.
    width = 1200;
    act(() => notify());
    expect(screen.queryByTestId('snap-outline')).toBeNull();
    fireEvent.pointerUp(handle);
    expect(
      within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ }),
    ).toBeTruthy();
  });

  it('drops no resize when Escape is pressed', async () => {
    setup(agent, [{ id: 'my-tickets', w: 2, h: 2 }]);
    const counts = await screen.findByRole('region', { name: 'My open tickets' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
    const handle = within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ });
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(handle, { clientX: 400, clientY: 400 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('snap-outline')).toBeNull();
    expect(
      within(counts).getByRole('button', { name: /Resize My open tickets: 2 by 2/ }),
    ).toBeTruthy();
  });

  it('resets to the default by clearing the saved layout', async () => {
    const user = userEvent.setup();
    const calls = setup(agent, [{ id: 'my-tickets', w: 2, h: 1 }]);
    await screen.findByRole('region', { name: 'My open tickets' });
    await user.click(screen.getByRole('button', { name: 'Edit layout' }));
    await user.click(screen.getByRole('button', { name: /Reset to default/ }));
    expect(screen.getByRole('region', { name: 'Upcoming' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save layout' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });
});
