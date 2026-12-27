import type { TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { Eye, ExternalLink, X } from 'lucide-react';
import { createContext, useContext, useEffect, useRef } from 'react';
import { FormError } from '@/components/auth-layout';
import { KindBadge } from '@/components/kind-badge';
import { PriorityText } from '@/components/priority-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import { referenceLabel } from '@/lib/reference';
import { STATUS_LABELS, STATUS_STYLES, teamLabel } from '@/lib/tickets';
import { cn } from '@/lib/utils';
import { Conversation } from './conversation';

/** Lets any ticket row ask the list page to peek at a ticket. */
const PeekContext = createContext<((reference: string) => void) | null>(null);
export const PeekProvider = PeekContext.Provider;

/** The small eye beside a ticket number that opens the peek. */
export function PeekButton({ ticket, className }: { ticket: TicketView; className?: string }) {
  const peek = useContext(PeekContext);
  if (!peek) return null;
  return (
    <button
      type="button"
      title="Peek at this ticket"
      aria-label={`Peek at ticket ${referenceLabel(ticket.reference)}`}
      onClick={(e) => {
        e.stopPropagation();
        peek(ticket.reference);
      }}
      className={cn(
        'inline-flex size-5 items-center justify-center rounded align-middle text-muted-foreground hover:bg-accent hover:text-foreground',
        className,
      )}
    >
      <Eye className="size-3.5" aria-hidden />
    </button>
  );
}

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="min-w-0 break-words">{children}</dd>
  </>
);

/**
 * A quick, read-only look at a ticket from the list: its properties and its
 * conversation in a panel on the right, without leaving the list. Escape closes it.
 */
export function PeekPanel({
  reference,
  labels,
  onClose,
}: {
  reference: string;
  labels: Map<string, string>;
  onClose: () => void;
}) {
  const ticket = useQuery({
    queryKey: ['tickets', reference],
    queryFn: () => api<TicketView>(`/tickets/${encodeURIComponent(reference)}`),
  });
  const panel = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // A preview or other dialog opened from the peek closes first.
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"]')) close.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [reference]);
  const t = ticket.data;
  const open = () => navigate(`/tickets/${reference}`);

  return (
    <aside
      ref={panel}
      tabIndex={-1}
      role="complementary"
      aria-label={`Peek at ticket ${referenceLabel(reference)}`}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-lg flex-col gap-2.5 overflow-y-auto border-l bg-card p-4 text-card-foreground shadow-lg outline-none"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="font-mono text-xs text-muted-foreground">
            {referenceLabel(reference)}
          </span>
          {t && <KindBadge kind={t.kind} className="ml-2" />}
          <h2 className="text-lg font-semibold break-words">{t?.subject ?? 'Loading…'}</h2>
        </div>
        <Button variant="ghost" size="icon" aria-label="Close peek" onClick={onClose}>
          <X />
        </Button>
      </div>
      <FormError error={ticket.error} />
      {t && (
        <>
          <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-sm">
            <Row label="Status">
              <Badge className={STATUS_STYLES[t.status]}>{STATUS_LABELS[t.status]}</Badge>
            </Row>
            <Row label="Priority">
              <PriorityText ticket={t} />
            </Row>
            <Row label="Contact">
              {t.requester
                ? (t.requester.displayName ?? t.requester.email)
                : (t.company?.name ?? 'No requester')}
            </Row>
            {t.company && t.requester && <Row label="Company">{t.company.name}</Row>}
            <Row label="Assigned to">{t.assignee?.displayName ?? 'Unassigned'}</Row>
            <Row label="Team">{t.team ? teamLabel(labels, t.team) : 'No team'}</Row>
            {t.tags.length > 0 && <Row label="Tags">{t.tags.join(', ')}</Row>}
          </dl>
          <Button variant="outline" className="justify-self-start" onClick={open}>
            <ExternalLink /> Open full ticket
          </Button>
          <Conversation key={t.id} ticket={t} readOnly />
        </>
      )}
    </aside>
  );
}
