import type { TicketView } from '@supportmain/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TicketSubject } from './done';

afterEach(cleanup);

const ticket = (status: TicketView['status']) =>
  ({ subject: 'Printer offline', status }) as TicketView;

describe('TicketSubject', () => {
  it('ticks and strikes through resolved and closed tickets only', () => {
    render(<TicketSubject ticket={ticket('resolved')} />);
    expect(screen.getByLabelText('Done')).toBeTruthy();
    expect(screen.getByText('Printer offline').className).toContain('line-through');
    cleanup();
    render(<TicketSubject ticket={ticket('closed_no_response')} />);
    expect(screen.getByLabelText('Done')).toBeTruthy();
    cleanup();
    render(<TicketSubject ticket={ticket('open')} />);
    expect(screen.queryByLabelText('Done')).toBeNull();
    expect(screen.getByText('Printer offline').className).not.toContain('line-through');
  });
});
