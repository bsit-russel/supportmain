import type { PersonalTaskView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TasksSection } from './tasks';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mockTasks(initial: PersonalTaskView[]) {
  let tasks = [...initial];
  let next = 1;
  const order = () => [
    ...tasks.filter((t) => !t.doneAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    ...tasks.filter((t) => t.doneAt),
  ];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    let result: unknown = null;
    if (method === 'GET') result = order();
    if (method === 'POST') {
      const task: PersonalTaskView = {
        id: `new${next}`,
        title: String(body.title),
        dueDate: (body.dueDate as string | null) ?? null,
        dueTime: null,
        doneAt: null,
        archived: false,
        remindAt: null,
        createdAt: `2026-12-1${next++}T00:00:00Z`,
      };
      tasks.push(task);
      result = task;
    }
    if (method === 'PATCH') {
      const id = url.split('/').at(-1);
      tasks = tasks.map((t) =>
        t.id === id
          ? {
              ...t,
              ...('title' in body ? { title: String(body.title) } : {}),
              ...('done' in body ? { doneAt: body.done ? '2026-12-10T10:00:00Z' : null } : {}),
            }
          : t,
      );
      result = tasks.find((t) => t.id === id);
    }
    return new Response(JSON.stringify(result), {
      status: method === 'POST' ? 201 : 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const task = (
  id: string,
  title: string,
  extra: Partial<PersonalTaskView> = {},
): PersonalTaskView => ({
  id,
  title,
  dueDate: null,
  dueTime: null,
  doneAt: null,
  archived: false,
  remindAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  ...extra,
});

const titles = () =>
  within(screen.getByRole('list', { name: 'Tasks' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);

describe('TasksSection', () => {
  it('ticks a task off, which moves it to the bottom with a line through it', async () => {
    mockTasks([
      task('a', 'Order toner', { createdAt: '2026-12-02T00:00:00Z' }),
      task('b', 'Call the landlord'),
    ]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksSection />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Order toner')).toBeTruthy();
    expect(titles()).toEqual(['Order toner', 'Call the landlord']);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Mark “Order toner” as done' }));
    await waitFor(() => expect(titles()).toEqual(['Call the landlord', 'Order toner']));
    expect(screen.getByText('Order toner').className).toContain('line-through');
    expect(screen.getByText('1 to do')).toBeTruthy();
  });

  it('adds a task with the New task button', async () => {
    const fetchMock = mockTasks([]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksSection />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('No tasks. Add one with New task.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'New task' }));
    await userEvent.type(screen.getByLabelText('Task'), 'Renew domain');
    await userEvent.click(screen.getByRole('button', { name: 'Add task' }));
    expect(await screen.findByText('Renew domain')).toBeTruthy();
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      title: 'Renew domain',
      remindAt: null,
      dueDate: null,
      dueTime: null,
    });
  });
});
