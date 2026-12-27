/**
 * The subject a customer's email gets for a ticket: the ticket's own number once at the front.
 * Mirrors `ticketSubject` in the API: a number typed or pasted into the subject (the readable
 * "261210-0001" or an older "T-1042", in square brackets) and reply prefixes are taken out, so
 * only one number ever shows.
 */
export function emailSubject(reference: string, subject: string): string {
  let base = subject;
  for (;;) {
    const before = base;
    base = base
      .replace(/\[\s*(?:ticket\s*)?#?(?:(?:t-?)?\d{6}-?\d{4}|t-?\d{1,9})\s*\]/gi, ' ')
      .replace(/^\s*(?:(?:re|fw|fwd)\s*:\s*)+/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (base === before) break;
  }
  return `[${reference}] ${base || '(no subject)'}`;
}
