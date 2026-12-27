import type { AuthUser, CalendarItem } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CalendarPage } from './page';
import { addDays, isoDay, mondayOf, startOfDay } from './shared';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const user = { id: 'me', displayName: 'Anika Botha' } as AuthUser;
const monday = mondayOf(new Date());
const at = (day: Date, h: number, m = 0) =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).toISOString();

const ticket = (key: string, title: string, over: Partial<CalendarItem> = {}): CalendarItem => ({
  key,
  kind: 'ticket',
  title,
  reference: '261211-0001',
  why: 'due',
  start: at(monday, 10),
  end: null,
  allDay: false,
  date: null,
  owner: { id: 'me', name: 'Anika Botha' },
  dueAt: null,
  remindAt: null,
  visit: null,
  remindMinutes: null,
  ...over,
});
const task = (key: string, title: string, over: Partial<CalendarItem> = {}): CalendarItem => ({
  key,
  kind: 'task',
  title,
  reference: null,
  why: 'task',
  start: at(monday, 0),
  end: null,
  allDay: true,
  date: isoDay(monday),
  owner: { id: 'me', name: 'Anika Botha' },
  dueAt: null,
  remindAt: null,
  visit: null,
  remindMinutes: null,
  ...over,
});

function mock(items: CalendarItem[] = [], forPieter: CalendarItem[] = []) {
  const json = (v: unknown) =>
    new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/calendar?') || url.includes('/calendar?')) {
      const who = new URL(url, 'http://x').searchParams.get('userId');
      return json({
        person: { id: who, displayName: who === 'pieter' ? 'Pieter Nel' : 'Anika Botha' },
        items: who === 'pieter' ? forPieter : items,
      });
    }
    if (url.endsWith('/colleagues'))
      return json([
        { id: 'me', displayName: 'Anika Botha' },
        { id: 'pieter', displayName: 'Pieter Nel' },
      ]);
    if (url.endsWith('/my-tasks')) return json([]);
    return json(null);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CalendarPage user={user} />
    </QueryClientProvider>,
  );

describe('Calendar page', () => {
  it('shows Monday to Friday by default and adds the weekend on request', async () => {
    mock();
    open();
    const grid = await screen.findByLabelText('Week calendar');
    expect(within(grid).queryByText('Saturday')).toBeNull();
    await userEvent.click(screen.getByLabelText('Show weekends'));
    expect(within(grid).getByText('Saturday', { selector: '.lg\\:inline' })).toBeTruthy();
    expect(localStorage.getItem('supportmain.calendar-weekends')).toBe('on');
  });

  it('puts all-day items at the top and colours tickets and tasks differently', async () => {
    mock([ticket('t:due', 'Printer offline'), task('k:task', 'Order toner')]);
    open();
    const allDay = await screen.findByLabelText('All-day');
    const toner = within(allDay).getByText('Order toner');
    expect(toner.closest('a')!.dataset.kind).toBe('task');
    expect(toner.closest('a')!.className).toContain('sky');
    const printer = (await screen.findAllByText(/Printer offline/))[0]!;
    expect(printer.closest('a')!.dataset.kind).toBe('ticket');
    expect(printer.closest('a')!.className).toContain('teal');
    expect(printer.closest('a')!.getAttribute('href')).toBe('/tickets/261211-0001');
    expect(within(allDay).queryByText(/Printer offline/)).toBeNull();
  });

  it('shows three items a day in the month, then +N more', async () => {
    // The month view hides weekends by default, so use a weekday in the current month.
    let day = startOfDay(new Date());
    while (day.getDay() === 0 || day.getDay() === 6) day = addDays(day, -1);
    if (day.getMonth() !== new Date().getMonth()) day = addDays(day, 3);
    mock(
      Array.from({ length: 5 }, (_, i) => ticket(`t${i}`, `Job ${i}`, { start: at(day, 8 + i) })),
    );
    open();
    await userEvent.click(await screen.findByRole('tab', { name: 'Month' }));
    const cell = (await screen.findByLabelText('Month calendar')).querySelector(
      `[data-day="${isoDay(day)}"]`,
    ) as HTMLElement;
    await within(cell).findByText(/Job 0/);
    expect(within(cell).getAllByRole('link')).toHaveLength(3);
    expect(within(cell).getByText('+2 more')).toBeTruthy();
  });

  it('shows the organisation’s own holidays, not ones switched off', async () => {
    const fetchMock = mock();
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('/timesheets/holidays')
        ? new Response(
            JSON.stringify({
              zaHolidays: false,
              holidays: [
                { date: isoDay(monday), name: 'Company day', source: 'added', removed: false },
              ],
            }),
            { headers: { 'content-type': 'application/json' } },
          )
        : before(url),
    );
    open();
    expect((await screen.findAllByTitle('Company day')).length).toBeGreaterThan(0);
  });

  it('views a colleague by typed name and goes back with Me', async () => {
    const fetchMock = mock([], [ticket('p', 'Pieter’s ticket')]);
    open();
    await screen.findByLabelText('Week calendar');
    const picker = await screen.findByRole('combobox', { name: 'Show calendar for' });
    await userEvent.type(picker, 'pie');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(await screen.findByText('Pieter Nel’s calendar')).toBeTruthy();
    expect((await screen.findAllByText(/Pieter’s ticket/)).length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('userId=pieter'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Me' }));
    expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeTruthy();
  });

  it('moves a week at a time with Previous, Next and Today', async () => {
    const fetchMock = mock();
    open();
    await screen.findByLabelText('Week calendar');
    const heading = () => screen.getByRole('heading', { level: 2 }).textContent;
    const first = heading();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(heading()).not.toBe(first);
    await userEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(heading()).toBe(first);
    expect(fetchMock).toHaveBeenCalled();
  });
});
