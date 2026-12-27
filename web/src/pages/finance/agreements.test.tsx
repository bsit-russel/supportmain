import type { FinanceAgreementList, FinanceAgreementRow } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgreementsPage } from './agreements';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (over: Partial<FinanceAgreementRow>): FinanceAgreementRow => ({
  companyId: 'c1',
  companyName: 'Acme',
  type: 'managed',
  name: null,
  contactName: null,
  amountCents: null,
  billingCycle: null,
  dateStart: null,
  dateEnd: null,
  status: null,
  cancelled: false,
  siteId: null,
  siteName: null,
  departmentId: null,
  departmentName: null,
  subcontractor: null,
  territory: null,
  prorate: false,
  companyType: null,
  nextInvoiceOn: null,
  nextInvoiceOverride: null,
  sla: 'default',
  ...over,
});

const list = (canEdit: boolean): FinanceAgreementList => ({
  currency: 'ZAR',
  canEdit,
  territories: [],
  companyTypes: [],
  rows: [
    row({
      companyId: 'c1',
      companyName: 'Acme',
      name: 'Managed 2026',
      amountCents: 1_250_000,
      billingCycle: 'monthly',
      status: 'active',
      nextInvoiceOn: '2027-01-15',
      contactName: 'Naledi',
    }),
    row({ companyId: 'c2', companyName: 'Zeta', type: 'ad_hoc', sla: 'custom' }),
    row({
      companyId: 'c3',
      companyName: 'Beta',
      type: 'block_hours',
      status: 'expired',
      amountCents: 5000,
    }),
  ],
});

function show(canEdit: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes('table-preferences') ? { hidden: [], widths: {} } : list(canEdit),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AgreementsPage />
    </QueryClientProvider>,
  );
}

const companies = () =>
  within(screen.getByRole('table', { name: 'Agreements' }))
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('cell')[2]?.textContent);

describe('AgreementsPage', () => {
  it('shows every column with the currency in the amount heading', async () => {
    show(false);
    await screen.findByText('Managed 2026');
    for (const heading of [
      'Agreement Type',
      'Agreement Name',
      'Company Name',
      'Contact',
      'Amount (ZAR)',
      'Billing Cycle',
      'Date Start',
      'Date End',
      'Status',
      'Location',
      'Department',
      'Subcontractor',
      'Territory',
      'Prorate',
      'Company Type',
      'Next Invoice Date',
      'SLA',
    ]) {
      expect(screen.getByRole('button', { name: heading })).toBeTruthy();
    }
    // There is no Level column.
    expect(screen.queryByRole('button', { name: 'Level' })).toBeNull();
    expect(screen.getByText('12 500,00')).toBeTruthy();
    expect(screen.getByText('Custom')).toBeTruthy();
  });

  it('sorts by a heading, then back the other way, and filters', async () => {
    show(false);
    await screen.findByText('Managed 2026');
    expect(companies()).toEqual(['Acme', 'Beta', 'Zeta']);
    await userEvent.click(screen.getByRole('button', { name: 'Company Name' }));
    expect(companies()).toEqual(['Zeta', 'Beta', 'Acme']);
    await userEvent.click(screen.getByRole('button', { name: 'Amount (ZAR)' }));
    expect(companies()).toEqual(['Zeta', 'Beta', 'Acme']);
    await userEvent.click(screen.getByRole('button', { name: 'Amount (ZAR)' }));
    expect(companies()).toEqual(['Acme', 'Beta', 'Zeta']);
    await userEvent.type(screen.getByLabelText('Filter agreements'), 'naledi');
    expect(companies()).toEqual(['Acme']);
    await userEvent.clear(screen.getByLabelText('Filter agreements'));
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'expired');
    expect(companies()).toEqual(['Beta']);
    await userEvent.selectOptions(screen.getByLabelText('Status'), '');
    await userEvent.selectOptions(screen.getByLabelText('Agreement type'), 'ad_hoc');
    expect(companies()).toEqual(['Zeta']);
  });

  it('offers editing only to people who may change agreements', async () => {
    show(false);
    await screen.findByText('Managed 2026');
    expect(screen.queryByRole('button', { name: /Edit finance details/ })).toBeNull();
    cleanup();
    show(true);
    expect(
      await screen.findByRole('button', { name: 'Edit finance details for Acme' }),
    ).toBeTruthy();
  });
});
