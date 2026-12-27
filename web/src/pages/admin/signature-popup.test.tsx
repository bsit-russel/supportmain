import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsPopup } from './signature-popup';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const view = (own: string | null) => ({
  own,
  effective: { html: own ?? '<p>Support dept</p>', source: { kind: 'group', name: 'Support' } },
  inherited: { html: '<p>Support dept</p>', source: { kind: 'group', name: 'Support' } },
});

describe('settings popup', () => {
  it('shows where an empty signature comes from, and saves a typed one', async () => {
    const puts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('signature/clean')) return json({ html: '<b>Team</b>' });
        if (init?.method === 'PUT') {
          puts.push(`${url} ${String(init.body)}`);
          return json(view('<b>Team</b>'));
        }
        return json(view(null));
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPopup
          title="Service Desk"
          targets={[
            { path: 'nodes/n1', label: 'Service Desk (everyone in it)' },
            { path: 'users/u1', label: 'Anika' },
          ]}
          onClose={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/inherited from Support/)).toBeTruthy();
    expect(screen.getByLabelText('Set the signature for')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Source' }));
    await userEvent.type(screen.getByLabelText('Signature HTML'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Save source' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toContain('/api/signatures/nodes/n1');
    expect(puts[0]).toContain('<b>Team</b>');
  });
});
