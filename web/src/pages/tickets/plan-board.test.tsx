import type { ProjectPlan, ProjectSubtaskView, TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { laneOf, PlanBoard, stageOf } from './plan-board';
import type { Call } from './plan';

/** Drags a card onto a column the way the browser does, with a small data store. */
function drag(cardTitle: string, region: string) {
  const store: Record<string, string> = {};
  const dataTransfer = {
    setData: (k: string, v: string) => (store[k] = v),
    getData: (k: string) => store[k] ?? '',
    effectAllowed: 'move',
  };
  const card = screen.getByText(cardTitle).closest('article')!;
  fireEvent.dragStart(card, { dataTransfer });
  const target = screen.getByRole('region', { name: region });
  fireEvent.dragOver(target, { dataTransfer });
  fireEvent.drop(target, { dataTransfer });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const task = (id: string, over: Partial<ProjectSubtaskView> = {}): ProjectSubtaskView => ({
  id,
  title: `Task ${id}`,
  done: false,
  started: false,
  onHold: false,
  doneAt: null,
  owner: null,
  ownerExternal: null,
  dueDate: null,
  dueTime: null,
  scheduledStart: null,
  scheduledEnd: null,
  remindMinutes: null,
  ...over,
});

const plan = (over: Partial<ProjectPlan> = {}): ProjectPlan => ({
  phases: [
    {
      id: 'p1',
      name: 'Survey',
      done: 1,
      total: 4,
      complete: false,
      subtasks: [
        task('a'),
        task('b', { started: true, owner: { id: 'u1', displayName: 'Ann Agent' } }),
        task('c', { done: true, started: true, owner: { id: 'u1', displayName: 'Ann Agent' } }),
        task('d', { ownerExternal: 'ACME' }),
        task('h', { started: true, onHold: true }),
      ],
    },
  ],
  done: 1,
  total: 4,
  percent: 25,
  canEdit: true,
  canReopen: false,
  canBill: false,
  timeRequired: false,
  ...over,
});

function setup(p: ProjectPlan, userId = 'me') {
  const mutate = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify([{ id: 'u1', displayName: 'Ann Agent' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanBoard
        ticket={{ status: 'open', reference: '261223-0001' } as TicketView}
        plan={p}
        call={{ mutate, isPending: false, reset: vi.fn() } as unknown as Call}
        userId={userId}
      />
    </QueryClientProvider>,
  );
  return mutate;
}

describe('board helpers', () => {
  it('sorts a subtask into a stage and a person column', () => {
    expect(stageOf(task('a'))).toBe('todo');
    expect(stageOf(task('a', { started: true }))).toBe('doing');
    expect(stageOf(task('a', { started: true, done: true }))).toBe('done');
    expect(laneOf(task('a'))).toBe('none');
    expect(laneOf(task('a', { ownerExternal: 'ACME' }))).toBe('ext:ACME');
    expect(laneOf(task('a', { owner: { id: 'u1', displayName: 'Ann' } }))).toBe('u1');
  });
});

describe('subtask board', () => {
  it('puts each subtask in its status column', () => {
    setup(plan());
    const col = (name: string) => within(screen.getByRole('region', { name }));
    expect(col('Not started').getByText('Task a')).toBeTruthy();
    expect(col('Not started').getByText('Task d')).toBeTruthy();
    expect(col('In progress').getByText('Task b')).toBeTruthy();
    expect(col('Complete').getByText('Task c')).toBeTruthy();
    expect(col('On hold').getByText('Task h')).toBeTruthy();
  });

  it('puts a card on hold by dragging it there', () => {
    const mutate = setup(plan());
    drag('Task a', 'On hold');
    expect(mutate).toHaveBeenCalledWith({
      method: 'PATCH',
      path: '/subtasks/a',
      body: { onHold: true },
    });
  });

  it('opens a small list at the button and assigns from it', async () => {
    const mutate = setup(plan());
    await userEvent.click(screen.getByLabelText('Assign Task a'));
    const list = screen.getByRole('dialog', { name: 'Assign to' });
    expect(within(list).getByText('Cancel')).toBeTruthy();
    await userEvent.click(within(list).getByText('Ann Agent'));
    expect(mutate).toHaveBeenCalledWith({
      method: 'PATCH',
      path: '/subtasks/a',
      body: { ownerUserId: 'u1', ownerExternal: null },
    });
  });

  it('moves a card to In progress by dragging, and saves straight away', () => {
    const mutate = setup(plan());
    drag('Task a', 'In progress');
    expect(mutate).toHaveBeenCalledWith({
      method: 'PATCH',
      path: '/subtasks/a',
      body: { started: true, onHold: false },
    });
  });

  it('opens the complete form, with its required note, instead of completing at once', () => {
    const mutate = setup(plan());
    drag('Task b', 'Complete');
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: /Complete “Task b”/ })).toBeTruthy();
  });

  it('has no status drop-down on cards, and only the owner may drag their own', () => {
    setup(plan({ canEdit: false }), 'u1');
    expect(screen.queryByLabelText('Status of Task b')).toBeNull();
    expect(screen.queryByLabelText('Assign Task b')).toBeNull();
    const own = screen.getByText('Task b').closest('article')!;
    const other = screen.getByText('Task a').closest('article')!;
    expect(own.getAttribute('draggable')).toBe('true');
    expect(other.getAttribute('draggable')).not.toBe('true');
  });

  it('shows a column per person and one for outside owners', async () => {
    setup(plan());
    await userEvent.selectOptions(screen.getByLabelText('Board columns'), 'person');
    expect(screen.getByRole('region', { name: 'No owner' })).toBeTruthy();
    expect(
      within(screen.getByRole('region', { name: 'Ann Agent' })).getByText('Task b'),
    ).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'ACME' })).getByText('Task d')).toBeTruthy();
    // Complete cards are hidden until asked for.
    expect(screen.queryByText('Task c')).toBeNull();
    await userEvent.click(screen.getByLabelText('Show complete'));
    expect(screen.getByText('Task c')).toBeTruthy();
  });

  it('filters by phase', async () => {
    const p = plan();
    p.phases.push({
      id: 'p2',
      name: 'Cabling',
      done: 0,
      total: 1,
      complete: false,
      subtasks: [task('z')],
    });
    setup(p);
    expect(screen.getByText('Task z')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Survey/ }));
    expect(screen.queryByText('Task z')).toBeNull();
  });

  it('lists every phase, even an empty one, and adds a subtask from the board', async () => {
    const p = plan();
    p.phases.push({ id: 'p3', name: 'Handover', done: 0, total: 0, complete: false, subtasks: [] });
    setup(p);
    expect(screen.getByRole('button', { name: /^Handover/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Subtask/ }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByLabelText('Add to phase')).toBeTruthy();
  });
});
