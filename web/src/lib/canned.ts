import type { CannedResponseView, TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

export function useCannedResponses() {
  return useQuery({
    queryKey: ['canned-responses'],
    queryFn: () => api<CannedResponseView[]>('/canned-responses'),
  });
}

/** The placeholders a canned response can hold, shown on the Canned responses page. */
export const PLACEHOLDERS: { token: string; meaning: string }[] = [
  { token: '{{customer_name}}', meaning: 'the customer’s name (or email if there is no name)' },
  { token: '{{ticket_ref}}', meaning: 'the ticket number' },
  { token: '{{ticket_subject}}', meaning: 'the ticket’s subject' },
  { token: '{{agent_name}}', meaning: 'your name' },
];

/** Fills in the placeholders for a ticket. Unknown ones are left as typed. */
export function fillPlaceholders(
  text: string,
  ticket: TicketView,
  agentName: string | null,
): string {
  const values: Record<string, string | null> = {
    customer_name: ticket.requester?.displayName ?? ticket.requester?.email ?? null,
    ticket_ref: ticket.reference,
    ticket_subject: ticket.subject,
    agent_name: agentName,
  };
  return text.replace(
    /\{\{\s*(\w+)\s*\}\}/g,
    (whole, key: string) => (Object.hasOwn(values, key) ? values[key] : null) ?? whole,
  );
}
