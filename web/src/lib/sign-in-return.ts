/**
 * Signing in with Microsoft leaves the app and comes back to the front page. When someone
 * started on a ticket (from a desktop app card or an email link), take them back to it.
 * Only ticket addresses are remembered, in this tab only.
 */
const KEY = 'sm-return-to';
const TICKET = /^\/tickets\/[A-Za-z0-9._~%-]+$/;

export function rememberTicket(path: string = window.location.pathname): void {
  if (TICKET.test(path)) sessionStorage.setItem(KEY, path);
  // A failed sign-in comes back to "/": trying again must not forget the ticket.
  else if (path !== '/') sessionStorage.removeItem(KEY);
}

/** The ticket to go back to, once. */
export function takeRememberedTicket(): string | null {
  const path = sessionStorage.getItem(KEY);
  sessionStorage.removeItem(KEY);
  return path && TICKET.test(path) ? path : null;
}
