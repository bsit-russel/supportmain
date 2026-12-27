/**
 * How a reference is shown: "Ticket #261210-0002" and
 * "Task #261210-0001". The plain reference ("261210-0002", "K-261210-0001") stays the
 * identifier in links and the API, because tickets and tasks are counted separately.
 */
export function referenceLabel(reference: string): string {
  if (reference.startsWith('K-')) return `Task #${reference.slice(2)}`;
  return `Ticket #${reference}`;
}
