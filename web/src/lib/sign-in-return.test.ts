import { beforeEach, describe, expect, it } from 'vitest';
import { rememberTicket, takeRememberedTicket } from './sign-in-return';

describe('returning to a ticket after Microsoft sign-in', () => {
  beforeEach(() => sessionStorage.clear());

  it('hands back a ticket address once', () => {
    rememberTicket('/tickets/261225-0001');
    expect(takeRememberedTicket()).toBe('/tickets/261225-0001');
    expect(takeRememberedTicket()).toBeNull();
  });

  it('keeps the ticket when sign-in is tried again from the front page', () => {
    rememberTicket('/tickets/261225-0001');
    rememberTicket('/');
    expect(takeRememberedTicket()).toBe('/tickets/261225-0001');
  });

  it('remembers nothing else', () => {
    for (const path of ['/', '/settings/admin', '//evil.example/tickets/1', '/tickets/a/b']) {
      rememberTicket(path);
      expect(takeRememberedTicket()).toBeNull();
    }
  });
});
