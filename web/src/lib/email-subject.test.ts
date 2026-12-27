import { describe, expect, it } from 'vitest';
import { emailSubject } from './email-subject';

describe('emailSubject', () => {
  it('shows one ticket number at the front', () => {
    expect(emailSubject('261210-0001', 'Printer down')).toBe('[261210-0001] Printer down');
    expect(emailSubject('261210-0001', 'Re: [261210-0001] Printer [T-1042]')).toBe(
      '[261210-0001] Printer',
    );
    expect(emailSubject('261210-0001', 'Order [urgent] 123')).toBe(
      '[261210-0001] Order [urgent] 123',
    );
    expect(emailSubject('261210-0001', 'Printer [2] offline [Ticket 261210-0002]')).toBe(
      '[261210-0001] Printer [2] offline',
    );
    expect(emailSubject('261210-0001', ' ')).toBe('[261210-0001] (no subject)');
  });
});
