import type { TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BookingExtras } from './upcoming';
import { SitePicker } from './site-picker';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticket = (over: Partial<TicketView> = {}): TicketView =>
  ({
    reference: '261226-0001',
    company: { id: 'c1', name: 'Acme' },
    requester: { id: 'r1', email: 'a@acme.test', displayName: 'A', company: null, vip: false },
    site: null,
    ...over,
  }) as TicketView;

function show(t: TicketView, value: string | null, disabled = false) {
  const onChange = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            { id: 's2', name: 'Branch', address: '2 Side', forRequester: false },
            { id: 's1', name: 'Head office', address: '1 Main', forRequester: true },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SitePicker ticket={t} value={value} disabled={disabled} onChange={onChange} />
    </QueryClientProvider>,
  );
  return onChange;
}

describe('SitePicker', () => {
  it('lists the requester’s sites apart and reports a choice', async () => {
    const onChange = show(ticket(), null);
    const select = (await screen.findByRole('combobox', { name: 'Site' })) as HTMLSelectElement;
    await screen.findByRole('option', { name: 'Head office' });
    expect(screen.getByRole('group', { name: 'Requester’s sites' })).toBeTruthy();
    fireEvent.change(select, { target: { value: 's2' } });
    expect(onChange).toHaveBeenCalledWith('s2');
    fireEvent.change(select, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('only shows the site to someone who can’t change the ticket', () => {
    show(ticket({ site: { id: 's1', name: 'Head office', address: '1 Main' } }), 's1', true);
    expect(screen.getByText('Head office')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('asks for a customer first', () => {
    show(ticket({ company: null }), null);
    expect(screen.getByText('Choose a customer first')).toBeTruthy();
  });
});

describe('BookingExtras', () => {
  it('waits for a site before the On-site tick can be used', () => {
    const onOnSite = vi.fn();
    render(
      <BookingExtras
        siteName={null}
        onSite={false}
        onOnSite={onOnSite}
        remind={15}
        onRemind={() => {}}
      />,
    );
    expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
  });

  it('ticks On-site and changes the reminder', () => {
    const onOnSite = vi.fn();
    const onRemind = vi.fn();
    render(
      <BookingExtras
        siteName="Plant"
        onSite={false}
        onOnSite={onOnSite}
        remind={15}
        onRemind={onRemind}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox'));
    expect(onOnSite).toHaveBeenCalledWith(true);
    fireEvent.change(screen.getByLabelText('Reminder'), { target: { value: '' } });
    expect(onRemind).toHaveBeenCalledWith(null);
    fireEvent.change(screen.getByLabelText('Reminder'), { target: { value: '60' } });
    expect(onRemind).toHaveBeenLastCalledWith(60);
  });
});
