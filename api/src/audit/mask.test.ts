import { describe, expect, it } from 'vitest';
import { hideRates, maskEmails, maskValue } from './mask';

describe('rates in the audit log', () => {
  it('takes charge-out rates out of the details and leaves the rest', () => {
    expect(
      hideRates({
        companyId: 'c',
        from: { type: 'managed', hourlyRateCents: 95000 },
        to: { hourlyRateCents: 99000, rateFrom: '2027-01-01' },
        pricePerKmCents: 600,
        groups: { pay: { business: 1 } },
      }),
    ).toEqual({
      companyId: 'c',
      from: { type: 'managed' },
      to: { rateFrom: '2027-01-01' },
      groups: { pay: { business: 1 } },
    });
  });
});

describe("masking deleted people's details", () => {
  it('keeps the first letter and domain of email addresses', () => {
    expect(maskEmails('naledi.m@customer.co.za')).toBe('n•••@customer.co.za');
    expect(maskEmails('From Jo <jo@x.com> and ann@y.org')).toBe(
      'From Jo <j•••@x.com> and a•••@y.org',
    );
    expect(maskEmails('No address here')).toBe('No address here');
  });

  it('masks addresses anywhere inside details', () => {
    expect(
      maskValue({ email: 'a.b@c.com', nested: [{ name: 'x@y.co.za' }], count: 2, ok: true }),
    ).toEqual({ email: 'a•••@c.com', nested: [{ name: 'x•••@y.co.za' }], count: 2, ok: true });
  });
});
