import { describe, expect, it } from 'vitest';
import { addMonths, nextInvoiceOn, statusOf } from './agreement-table';

const open = { dateStart: '2026-01-15', dateEnd: null, cancelled: false };

describe('addMonths', () => {
  it('keeps the day, and clamps to the end of a short month', () => {
    expect(addMonths('2026-01-15', 1)).toBe('2026-02-15');
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28');
    expect(addMonths('2026-12-31', 12)).toBe('2027-12-31');
  });
});

describe('statusOf', () => {
  it('follows the dates, and cancelled wins', () => {
    expect(statusOf(open, '2026-06-01')).toBe('active');
    expect(statusOf({ ...open, dateStart: '2026-07-01' }, '2026-06-01')).toBe('upcoming');
    expect(statusOf({ ...open, dateEnd: '2026-05-31' }, '2026-06-01')).toBe('expired');
    // The end date itself is still active.
    expect(statusOf({ ...open, dateEnd: '2026-06-01' }, '2026-06-01')).toBe('active');
    expect(statusOf({ ...open, cancelled: true }, '2026-06-01')).toBe('cancelled');
    expect(statusOf({ dateStart: null, dateEnd: null, cancelled: false }, '2026-06-01')).toBeNull();
  });
});

describe('nextInvoiceOn', () => {
  const base = { ...open, billingCycle: 'monthly' as const, override: null };

  it('steps from the start date by the billing cycle', () => {
    expect(nextInvoiceOn(base, '2026-06-01')).toBe('2026-06-15');
    // Today counts: it is invoiced today.
    expect(nextInvoiceOn(base, '2026-06-15')).toBe('2026-06-15');
    expect(nextInvoiceOn(base, '2026-06-16')).toBe('2026-07-15');
    expect(nextInvoiceOn({ ...base, billingCycle: 'quarterly' }, '2026-06-01')).toBe('2026-07-15');
    expect(nextInvoiceOn({ ...base, billingCycle: 'yearly' }, '2026-06-01')).toBe('2027-01-15');
  });

  it('keeps a 31st on the last day of short months without drifting', () => {
    const month = { ...base, dateStart: '2026-01-31' };
    expect(nextInvoiceOn(month, '2026-02-01')).toBe('2026-02-28');
    expect(nextInvoiceOn(month, '2026-03-01')).toBe('2026-03-31');
  });

  it('starts at the start date for an upcoming agreement', () => {
    expect(nextInvoiceOn({ ...base, dateStart: '2026-09-01' }, '2026-06-01')).toBe('2026-09-01');
  });

  it('is the start date for a once-off, and nothing once it has passed', () => {
    const once = { ...base, billingCycle: 'once_off' as const };
    expect(nextInvoiceOn(once, '2026-01-01')).toBe('2026-01-15');
    expect(nextInvoiceOn(once, '2026-06-01')).toBeNull();
  });

  it('is nothing after the end date, when cancelled or expired, or without a cycle', () => {
    expect(nextInvoiceOn({ ...base, dateEnd: '2026-06-30' }, '2026-06-16')).toBeNull();
    expect(nextInvoiceOn({ ...base, cancelled: true }, '2026-06-01')).toBeNull();
    expect(nextInvoiceOn({ ...base, dateEnd: '2026-05-31' }, '2026-06-01')).toBeNull();
    expect(nextInvoiceOn({ ...base, billingCycle: null }, '2026-06-01')).toBeNull();
  });

  it('uses the override instead, unless cancelled or expired', () => {
    expect(nextInvoiceOn({ ...base, override: '2026-06-28' }, '2026-06-01')).toBe('2026-06-28');
    expect(
      nextInvoiceOn({ ...base, override: '2026-06-28', cancelled: true }, '2026-06-01'),
    ).toBeNull();
    expect(
      nextInvoiceOn({ ...base, billingCycle: null, override: '2026-06-28' }, '2026-06-01'),
    ).toBe('2026-06-28');
  });
});
