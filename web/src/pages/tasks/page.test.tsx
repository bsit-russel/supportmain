import type { PersonalTaskView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@supportmain/shared';
import { TasksPage } from './page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const task = (id: string, title: string, extra: Partial<PersonalTaskView> = {}) => ({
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

const user = { id: 'me', displayName: 'Anika Botha' } as AuthUser;

function mock() {
  const json = (v: unknown) =>
    new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/my-tasks'))
        return json([
          task('a', 'Open one'),
          task('b', 'Ticked today', { doneAt: '2026-12-11T08:00:00Z' }),
          task('c', 'Old one', { doneAt: '2026-12-01T08:00:00Z', archived: true }),
        ]);
      if (url.includes('/tickets?kind=project&assignee=me&status=')) {
        expect(url).toContain('sort=due');
        return json({
          tickets: [
            {
              id: 'p1',
              reference: '261217-0001',
              subject: 'Roll out new laptops',
              kind: 'project',
              dueAt: '2027-03-01T08:00:00Z',
            },
            {
              id: 'p2',
              reference: '261217-0002',
              subject: 'Move the server room',
              kind: 'project',
              dueAt: null,
            },
          ],
          next: null,
        });
      }
      if (url.endsWith('/colleagues'))
        return json([
          { id: 'me', displayName: 'Anika Botha' },
          { id: 'pieter', displayName: 'Pieter Nel' },
        ]);
      if (url.endsWith('/colleagues/pieter/tasks')) return json([task('p', 'Pieter job')]);
      return json(null);
    }),
  );
}

describe('TasksPage', () => {
  it('lists project tickets given to the person in a Projects group at the top', async () => {
    mock();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPage user={user} />
      </QueryClientProvider>,
    );
    const group = await screen.findByRole('region', { name: 'Projects' });
    expect(group.textContent).toContain('Roll out new laptops');
    expect(group.textContent).toContain('No due date');
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings[0]).toBe('Projects');
  });

  it('keeps archived tasks under a collapsed Completed section', async () => {
    mock();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPage user={user} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Open one')).toBeTruthy();
    expect(screen.getByText('Ticked today')).toBeTruthy();
    expect(screen.queryByText('Old one')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Completed \(1\)/ }));
    expect(screen.getByText('Old one')).toBeTruthy();
  });

  it('lets you type a colleague’s name to see their tasks read-only', async () => {
    mock();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPage user={user} />
      </QueryClientProvider>,
    );
    await screen.findByText('Open one');
    const picker = await screen.findByRole('combobox', { name: 'Show tasks for' });
    await userEvent.type(picker, 'pie');
    expect(screen.queryByRole('option', { name: 'Anika Botha' })).toBeNull();
    await userEvent.click(screen.getByRole('option', { name: 'Pieter Nel' }));
    expect(await screen.findByText('Pieter job')).toBeTruthy();
    expect(screen.queryByLabelText('Add a task')).toBeNull();
    expect(screen.getByText(/Only they can change it/)).toBeTruthy();
  });

  it('adds a task from the quick-add row with the Tomorrow chip', async () => {
    mock();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPage user={user} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Add a task' }));
    await userEvent.type(screen.getByLabelText('Task'), 'Water plants');
    await userEvent.click(screen.getByRole('button', { name: 'Tomorrow' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add task' }));
    const post = vi.mocked(fetch).mock.calls.find((c) => c[1]?.method === 'POST')!;
    const body = JSON.parse(String(post[1]!.body)) as { title: string; remindAt: string };
    expect(body.title).toBe('Water plants');
    const at = new Date(body.remindAt);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    expect(at.toDateString()).toBe(tomorrow.toDateString());
    expect(at.getHours()).toBe(9);
  });

  it('opens the schedule popup from the clock chip and sets a time', async () => {
    mock();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPage user={user} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Add a task' }));
    await userEvent.click(screen.getByRole('button', { name: 'Set a reminder' }));
    await userEvent.click(screen.getByRole('button', { name: new Date().toDateString() }));
    await userEvent.click(screen.getByLabelText('Set time'));
    expect((screen.getByLabelText('Set time') as HTMLInputElement).value).toMatch(/^\d\d:(00|30)$/);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: /^Reminder / })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear reminder' })).toBeTruthy();
  });

  it('sets a due date with an optional time, separate from the reminder', async () => {
    mock();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPage user={user} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Add a task' }));
    await userEvent.type(screen.getByLabelText('Task'), 'Send quote');
    await userEvent.click(screen.getByRole('button', { name: 'Set a due date' }));
    await userEvent.click(screen.getByRole('button', { name: new Date().toDateString() }));
    // The time is optional: Done with no time keeps it for any time that day.
    expect((screen.getByLabelText('Set time') as HTMLInputElement).value).toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add task' }));
    let post = vi.mocked(fetch).mock.calls.find((c) => c[1]?.method === 'POST')!;
    let body = JSON.parse(String(post[1]!.body)) as Record<string, unknown>;
    expect(body.dueTime).toBeNull();
    expect(body.remindAt).toBeNull();
    const d = new Date();
    expect(body.dueDate).toBe(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add a task' }));
    await userEvent.type(screen.getByLabelText('Task'), 'Call back');
    await userEvent.click(screen.getByRole('button', { name: 'Set a due date' }));
    await userEvent.click(screen.getByRole('button', { name: new Date().toDateString() }));
    await userEvent.type(screen.getByLabelText('Set time'), '14:30');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add task' }));
    post = vi
      .mocked(fetch)
      .mock.calls.filter((c) => c[1]?.method === 'POST')
      .at(-1)!;
    body = JSON.parse(String(post[1]!.body)) as Record<string, unknown>;
    expect(body.dueTime).toBe('14:30');
  });
});
