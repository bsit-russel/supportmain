import type { TicketView } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { fillPlaceholders } from './canned';

const ticket = {
  reference: '261211-0001',
  subject: 'Printer is jammed',
  requester: { displayName: 'Naledi', email: 'naledi@customer.co.za' },
} as TicketView;

describe('canned response placeholders', () => {
  it('fills in the ticket and the agent', () => {
    expect(
      fillPlaceholders(
        'Hi {{customer_name}}, re {{ ticket_ref }} ({{ticket_subject}}). {{agent_name}}',
        ticket,
        'Anika',
      ),
    ).toBe('Hi Naledi, re 261211-0001 (Printer is jammed). Anika');
  });

  it('falls back to the email, and leaves unknown placeholders as typed', () => {
    const noName = {
      ...ticket,
      requester: { email: 'a@b.co.za', displayName: null },
    } as TicketView;
    expect(fillPlaceholders('{{customer_name}} {{other}} {{agent_name}}', noName, null)).toBe(
      'a@b.co.za {{other}} {{agent_name}}',
    );
  });
});
