import type { TicketListPrefs, TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFS } from '@/lib/list-prefs';
import { CardList, TicketTable } from './layouts';
import { ViewMenu } from './view-menu';
import { ListHeader, listTemplate } from './layouts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticket = (n: number, over: Partial<TicketView> = {}): TicketView =>
  ({
    id: `id${n}`,
    reference: `26121${n}-0001`,
    subject: `Subject ${n}`,
    status: 'open',
    priority: 'medium',
    type: null,
    channel: 'email',
    requester: { id: 'r', email: 'a@b.co', displayName: 'Ann', company: null, vip: false },
    company: null,
    contacts: [],
    progress: null,
    timeSpentMinutes: 0,
    attachmentCount: 0,
    assignee: null,
    team: { id: 'team1', name: 'Tier 2' },
    dueAt: null,
    scheduledStart: null,
    scheduledEnd: null,
    tags: ['x', 'y'],
    cc: [],
    followUpOf: null,
    mergedInto: null,
    unknownSender: false,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-02T10:00:00Z',
    closedAt: null,
    ...over,
  }) as TicketView;

const wrap = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const props = {
  labels: new Map([['team1', 'Support › Tier 2']]),
  selected: [],
  onToggle: () => {},
  row: -1,
};

describe('card layout', () => {
  it('lets status and priority be changed only on tickets the person may edit', () => {
    wrap(
      <CardList
        {...props}
        tickets={[ticket(1), ticket(2)]}
        editable={(t) => t.reference === '261211-0001'}
      />,
    );
    expect(screen.getByLabelText('Status of Ticket #261211-0001')).toBeTruthy();
    expect(screen.getByLabelText('Priority of Ticket #261211-0001')).toBeTruthy();
    expect(screen.queryByLabelText('Status of Ticket #261212-0001')).toBeNull();
    expect(screen.queryByLabelText('Priority of Ticket #261212-0001')).toBeNull();
  });

  it('only drafts a status or priority choice until the Save button is pressed', async () => {
    const calls: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push([url, init?.method, init?.body]);
        return new Response(JSON.stringify(ticket(1)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    wrap(<CardList {...props} tickets={[ticket(1)]} editable={() => true} />);
    expect(screen.queryByLabelText('Save changes to Ticket #261211-0001')).toBeNull();
    await userEvent.selectOptions(
      screen.getByLabelText('Priority of Ticket #261211-0001'),
      'urgent',
    );
    // Nothing is sent yet.
    expect(calls).toEqual([]);
    // Discarding puts it back.
    await userEvent.click(screen.getByLabelText('Discard changes to Ticket #261211-0001'));
    expect(
      (screen.getByLabelText('Priority of Ticket #261211-0001') as HTMLSelectElement).value,
    ).toBe('medium');
    await userEvent.selectOptions(
      screen.getByLabelText('Priority of Ticket #261211-0001'),
      'urgent',
    );
    await userEvent.click(screen.getByLabelText('Save changes to Ticket #261211-0001'));
    expect(calls[0]).toEqual([
      expect.stringContaining('/tickets/261211-0001'),
      'PATCH',
      '{"priority":"urgent"}',
    ]);
  });
});

describe('table layout', () => {
  const prefs: TicketListPrefs = {
    ...DEFAULT_PREFS,
    layout: 'table',
    columns: ['reference', 'contact', 'subject', 'team', 'tags'],
  };
  const table = (p: TicketListPrefs, onSort = vi.fn(), onColumns = vi.fn()) =>
    wrap(
      <TicketTable
        {...props}
        tickets={[ticket(1)]}
        editable={() => true}
        prefs={p}
        onSort={onSort}
        onColumns={onColumns}
        onWidths={() => {}}
        allChosen={false}
        onToggleAll={() => {}}
      />,
    );

  it('shows the chosen columns in order, with team one level up', () => {
    table(prefs);
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual(['', 'Ticket', 'Contact', 'Subject', 'Team', 'Tags']);
    expect(screen.getByText('Support › Tier 2')).toBeTruthy();
    expect(screen.getByText('x, y')).toBeTruthy();
  });

  it('opens a ticket from its number or a double-click on the row, never from the subject', () => {
    table(prefs);
    expect(screen.queryByRole('link', { name: 'Subject 1' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Ticket #261211-0001' }).getAttribute('href')).toBe(
      '/tickets/261211-0001',
    );
    fireEvent.doubleClick(screen.getByText('Subject 1'));
    expect(window.location.pathname).toBe('/tickets/261211-0001');
    window.history.pushState(null, '', '/tickets');
    // The tick box keeps its own job.
    fireEvent.doubleClick(screen.getByLabelText('Select ticket Ticket #261211-0001'));
    expect(window.location.pathname).toBe('/tickets');
  });

  it('sorts by clicking a header, but not on tags', async () => {
    const onSort = vi.fn();
    table(prefs, onSort);
    await userEvent.click(screen.getByRole('button', { name: 'Team' }));
    expect(onSort).toHaveBeenCalledWith('team');
    expect(screen.queryByRole('button', { name: 'Tags' })).toBeNull();
  });

  it('chooses columns from a right-click menu on the headings', async () => {
    const onColumns = vi.fn();
    table(prefs, vi.fn(), onColumns);
    fireEvent.contextMenu(screen.getByRole('columnheader', { name: 'Team' }));
    const menu = screen.getByRole('menu', { name: 'Columns' });
    await userEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Status' }));
    expect(onColumns).toHaveBeenCalledWith([
      'reference',
      'contact',
      'subject',
      'team',
      'tags',
      'status',
    ]);
    await userEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Team' }));
    expect(onColumns).toHaveBeenLastCalledWith(['reference', 'contact', 'subject', 'tags']);
    // Ticket, Contact and Subject can't be switched off.
    expect(
      within(menu).getByRole('menuitemcheckbox', { name: 'Ticket' }).hasAttribute('disabled'),
    ).toBe(true);
    expect(
      within(menu).getByRole('menuitemcheckbox', { name: 'Contact' }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('reorders by dragging a heading onto another', () => {
    const onColumns = vi.fn();
    table(
      { ...prefs, columns: ['reference', 'contact', 'subject', 'team', 'tags', 'status'] },
      vi.fn(),
      onColumns,
    );
    const team = screen.getByRole('columnheader', { name: 'Team' });
    const status = screen.getByRole('columnheader', { name: 'Status' });
    fireEvent.dragStart(team);
    fireEvent.dragOver(status);
    fireEvent.drop(status);
    expect(onColumns).toHaveBeenCalledWith([
      'reference',
      'contact',
      'subject',
      'tags',
      'status',
      'team',
    ]);
    // While dragging, the edge where it would land is marked.
    fireEvent.dragStart(team);
    fireEvent.dragOver(status);
    expect(status.className).toContain('inset_-3px');
    fireEvent.dragEnd(team);
    expect(status.className).not.toContain('inset_-3px');
    // Contact and Subject move like the rest.
    expect(screen.getByRole('columnheader', { name: 'Contact' }).getAttribute('draggable')).toBe(
      'true',
    );
  });

  it('resizes a column by dragging its edge and saves the width', () => {
    const onWidths = vi.fn();
    wrap(
      <TicketTable
        {...props}
        tickets={[ticket(1)]}
        editable={() => true}
        prefs={prefs}
        onSort={vi.fn()}
        onColumns={vi.fn()}
        onWidths={onWidths}
        allChosen={false}
        onToggleAll={() => {}}
      />,
    );
    const edge = document.querySelector('[data-resize="team"]')!;
    fireEvent.mouseDown(edge, { clientX: 100 });
    fireEvent.mouseMove(document, { clientX: 160 });
    fireEvent.mouseUp(document);
    expect(onWidths).toHaveBeenCalledWith({ team: 210 });
  });

  it('fits a column to its contents when its heading edge is double-clicked', () => {
    const onWidths = vi.fn();
    // jsdom has no layout, so say every piece of content is 100px wide.
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 100 });
    try {
      wrap(
        <TicketTable
          {...props}
          tickets={[ticket(1)]}
          editable={() => true}
          prefs={prefs}
          onSort={vi.fn()}
          onColumns={vi.fn()}
          onWidths={onWidths}
          allChosen={false}
          onToggleAll={() => {}}
        />,
      );
      fireEvent.doubleClick(document.querySelector('[data-resize="team"]')!);
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', original);
    }
    expect(onWidths).toHaveBeenCalledWith({ team: 128 });
  });

  it('clips by default and wraps when asked', () => {
    table(prefs);
    expect(screen.getByText('x, y').className).toContain('truncate');
    cleanup();
    table({ ...prefs, wrap: true });
    expect(screen.getByText('x, y').className).not.toContain('truncate');
  });
});

const menuProps = {
  lists: [
    { id: 'mine', label: 'My open tickets' },
    { id: 'closed', label: 'Closed' },
  ],
  listId: 'mine',
  onChooseList: () => {},
};

describe('view menu', () => {
  it('lists the five layouts and shows table options only for the table', async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ViewMenu {...menuProps} prefs={DEFAULT_PREFS} onChange={onChange} />,
    );
    await userEvent.click(screen.getByLabelText('Change how tickets are shown'));
    const menu = screen.getByRole('menu');
    for (const name of ['Card', 'Classic', 'Compact', 'Table', 'Inbox']) {
      expect(within(menu).getByRole('menuitemradio', { name })).toBeTruthy();
    }
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'VIP tickets first' })).toBeTruthy();
    expect(within(menu).queryByText(/Columns/)).toBeNull();
    await userEvent.click(within(menu).getByRole('menuitemradio', { name: 'Table' }));
    expect(onChange).toHaveBeenCalledWith({ layout: 'table' });

    rerender(
      <ViewMenu {...menuProps} prefs={{ ...DEFAULT_PREFS, layout: 'table' }} onChange={onChange} />,
    );
    expect(screen.getByText(/Wrap long text/)).toBeTruthy();
    // Columns are chosen on the table headings, not here.
    expect(screen.queryByText(/Columns/)).toBeNull();
  });

  it('has no VIP option for classic and compact', async () => {
    render(
      <ViewMenu
        {...menuProps}
        prefs={{ ...DEFAULT_PREFS, layout: 'compact' }}
        onChange={() => {}}
      />,
    );
    await userEvent.click(screen.getByLabelText('Change how tickets are shown'));
    expect(screen.queryByRole('menuitemcheckbox', { name: 'VIP tickets first' })).toBeNull();
  });
});

describe('classic and compact headings', () => {
  it('give the five columns their saved widths and the subject the rest', () => {
    expect(listTemplate((k) => (k === 'list_status' ? 200 : 100))).toBe(
      '100px minmax(0,1fr) 200px 100px 100px 100px',
    );
  });

  it('can be resized by dragging their edges', () => {
    const start = vi.fn();
    render(<ListHeader template="1px 1fr" startResize={start} />);
    fireEvent.mouseDown(document.querySelector('[data-resize="list_status"]')!);
    expect(start).toHaveBeenCalledWith('list_status', expect.anything());
  });
});
