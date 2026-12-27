import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { columnWidths, DataTable, resizeColumn } from './data-table';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sum = (w: Record<string, number>) => Object.values(w).reduce((n, x) => n + x, 0);

describe('column widths', () => {
  it('start in proportion to the weights and fill the space', () => {
    const w = columnWidths(['a', 'b', 'c'], { a: 1, b: 2, c: 1 }, {}, 100);
    expect(w).toEqual({ a: 25, b: 50, c: 25 });
    expect(sum(columnWidths(['a', 'b'], { a: 1, b: 1 }, { a: 10 }, 100))).toBeCloseTo(100);
  });

  it('can be wider than the space, and never narrower', () => {
    expect(sum(columnWidths(['a', 'b'], { a: 1, b: 1 }, { a: 80, b: 60 }, 100))).toBeCloseTo(140);
    expect(sum(columnWidths(['a', 'b'], { a: 1, b: 1 }, { a: 20, b: 20 }, 100))).toBeCloseTo(100);
  });

  it('give a resized column its width and leave the others, so the table can grow', () => {
    const w = resizeColumn({ a: 25, b: 50, c: 25 }, 'a', 40, 100);
    expect(w).toEqual({ a: 40, b: 50, c: 25 });
  });

  it('share out the gap when a column shrinks, and never shrink one to nothing', () => {
    const w = resizeColumn({ a: 50, b: 50 }, 'a', 20, 100);
    expect(w.a).toBe(20);
    expect(w.b).toBeCloseTo(80);
    expect(resizeColumn({ a: 50, b: 50 }, 'a', 0, 100).a).toBeGreaterThanOrEqual(3);
  });
});

function show() {
  const puts: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ hidden: [], widths: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DataTable
        tableKey="agreements"
        ariaLabel="Demo"
        rows={[{ id: '1', name: 'Acme', note: 'Hello' }]}
        rowKey={(r) => r.id}
        columns={[
          {
            key: 'name',
            name: 'Name',
            label: 'Name',
            weight: 1,
            required: true,
            cell: (r) => r.name,
          },
          { key: 'note', name: 'Note', label: 'Note', weight: 1, cell: (r) => r.note },
        ]}
      />
    </QueryClientProvider>,
  );
  return puts;
}

describe('DataTable', () => {
  it('hides and shows columns from the Columns list and saves the choice', async () => {
    const puts = show();
    const table = () => screen.getByRole('table', { name: 'Demo' });
    expect(within(table()).getByText('Hello')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Columns' }));
    // A required column can't be switched off.
    expect((screen.getByRole('checkbox', { name: 'Name' }) as HTMLInputElement).disabled).toBe(
      true,
    );
    await userEvent.click(screen.getByRole('checkbox', { name: 'Note' }));
    expect(within(table()).queryByText('Hello')).toBeNull();
    expect(puts).toEqual([{ hidden: ['note'], widths: {} }]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Note' }));
    expect(within(table()).getByText('Hello')).toBeTruthy();
  });

  it('gives every shown column a percentage width', async () => {
    show();
    const cols = screen.getByRole('table', { name: 'Demo' }).querySelectorAll('col');
    expect([...cols].map((c) => c.style.width)).toEqual(['50%', '50%']);
  });
});
