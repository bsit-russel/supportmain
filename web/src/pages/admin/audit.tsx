import type { AuditAction, AuditEntry, AuditPage, NodeRole } from '@supportmain/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';
import { AUDIT_LABELS } from '@/lib/audit';
import { ROLE_LABELS } from './shared';

const REASONS: Record<string, string> = {
  wrong_password: 'wrong password',
  unknown_email: 'no account with that address',
  no_password: 'account has no password',
  no_account: 'no account with that address',
  invitation_not_accepted: 'invitation not accepted yet',
  manual: 'by choice',
  timeout: 'timed out after no activity',
  expired: 'session time limit reached',
};

const IDLE_ROLE_LABELS: Record<string, string> = {
  global_admin: 'Super admins',
  c_level: 'C-level',
  executive: 'Executives',
  lead: 'Managers',
  team_lead: 'Team leads',
  coordinator: 'Coordinators',
  member: 'Team members',
};

const when = new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'medium' });

/** Extra facts worth showing, in plain words. */
function describeDetails(entry: AuditEntry): string {
  const d = entry.details as Record<string, string | number | boolean | undefined>;
  const parts: string[] = [];
  if (d.role) parts.push(ROLE_LABELS[d.role as NodeRole] ?? String(d.role));
  if (d.nodeName) parts.push(String(d.nodeName));
  if (d.targetGroup) parts.push(`tickets of ${String(d.targetGroup)}`);
  if (d.ticketKind) parts.push(`${String(d.ticketKind)} tickets`);
  if (d.from && d.to) parts.push(`from “${String(d.from)}” to “${String(d.to)}”`);
  if (d.idleRole) parts.push(IDLE_ROLE_LABELS[String(d.idleRole)] ?? String(d.idleRole));
  if (d.reason === 'timeout' && typeof d.minutes === 'number') {
    parts.push(`timed out after ${d.minutes} minutes without activity`);
  } else if (d.reason) parts.push(REASONS[String(d.reason)] ?? String(d.reason));
  if (d.email && !entry.target) parts.push(String(d.email));
  if (d.method === 'microsoft') parts.push('with Microsoft');
  if (d.lockedNow) parts.push('account now locked');
  if (typeof d.count === 'number') parts.push(`${d.count} session${d.count === 1 ? '' : 's'}`);
  if (d.via) parts.push(`from the ${String(d.via)}`);
  return parts.join(' · ');
}

const time = new Intl.DateTimeFormat('en-ZA', { timeStyle: 'medium' });

/** Repeats this close together (in minutes) are shown as one line. */
const GROUP_GAP_MINUTES = 10;

/** A run of the same thing done by the same person, newest first. */
export interface EntryGroup {
  first: AuditEntry;
  entries: AuditEntry[];
}

/** What makes two entries "the same thing" for grouping. */
function sameness(e: AuditEntry): string {
  return [
    e.action,
    e.actor?.id,
    e.realActor?.id,
    e.target?.id,
    e.ipAddress,
    describeDetails(e),
  ].join('|');
}

/**
 * Folds repeats into one line: the same person doing the same thing again within
 * GROUP_GAP_MINUTES of the last time (so each repeat keeps the group going).
 */
export function groupEntries(entries: AuditEntry[]): EntryGroup[] {
  const groups: EntryGroup[] = [];
  for (const e of entries) {
    const last = groups.at(-1);
    const previous = last?.entries.at(-1);
    if (
      last &&
      previous &&
      sameness(previous) === sameness(e) &&
      Date.parse(previous.occurredAt) - Date.parse(e.occurredAt) <= GROUP_GAP_MINUTES * 60_000
    ) {
      last.entries.push(e);
    } else {
      groups.push({ first: e, entries: [e] });
    }
  }
  return groups;
}

/** The value, once it has stopped changing for a moment. */
function useDebounced(value: string, ms = 300): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** The audit log: who did what and when. For super admins. */
export function AuditTab() {
  const [what, setWhat] = useState('');
  const [person, setPerson] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // Wait for a pause in typing before asking the server.
  const typedWhat = useDebounced(what.trim().toLowerCase());
  const personText = useDebounced(person.trim());
  // "What" matches the plain description (or the code) of each kind of entry.
  const actions = typedWhat
    ? (Object.keys(AUDIT_LABELS) as AuditAction[]).filter(
        (a) => AUDIT_LABELS[a].toLowerCase().includes(typedWhat) || a.includes(typedWhat),
      )
    : null;
  const filters = {
    actions: actions?.join(',') ?? '',
    personText,
    from,
    to,
  };

  const log = useInfiniteQuery({
    queryKey: ['admin', 'audit', filters],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
      if (pageParam) query.set('before', pageParam);
      const text = query.toString();
      return api<AuditPage>(`/admin/audit${text ? `?${text}` : ''}`);
    },
    getNextPageParam: (last) => last.next,
    // Typed text that matches no kind of entry can't match anything.
    enabled: actions === null || actions.length > 0,
  });
  const noKindMatches = actions !== null && actions.length === 0;
  const entries = log.data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        A permanent record of sign-ins, changes to people and permissions, and who looked at
        personal information. Entries can’t be changed or deleted.
      </p>
      <div className="grid gap-2 sm:grid-cols-4">
        <div className="grid gap-1">
          <Label htmlFor="audit-what">What</Label>
          <Input
            id="audit-what"
            list="audit-what-options"
            placeholder="For example: sign"
            value={what}
            onChange={(e) => setWhat(e.target.value)}
          />
          <datalist id="audit-what-options">
            {Object.values(AUDIT_LABELS).map((label) => (
              <option key={label} value={label} />
            ))}
          </datalist>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="audit-person">Person</Label>
          <Input
            id="audit-person"
            placeholder="Part of a name or email"
            value={person}
            onChange={(e) => setPerson(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="audit-from">From</Label>
          <Input
            id="audit-from"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="audit-to">To</Label>
          <Input id="audit-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
      </div>

      <FormError error={log.error} />
      {noKindMatches ? (
        <p className="text-sm text-muted-foreground">Nothing matches these filters.</p>
      ) : log.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing matches these filters.</p>
      ) : (
        <ul className="grid divide-y rounded-md border" aria-label="Audit log entries">
          {groupEntries(entries).map(({ first: e, entries: repeats }) => {
            const details = describeDetails(e);
            const oldest = repeats.at(-1)!;
            return (
              <li key={e.id} className="grid gap-1 p-2 text-sm sm:grid-cols-[11rem_1fr]">
                <span className="text-muted-foreground">{when.format(new Date(e.occurredAt))}</span>
                <div className="grid gap-0.5">
                  <span>
                    <strong className="font-medium">
                      {e.actor?.displayName ?? (e.actor ? 'A removed person' : 'Someone')}
                    </strong>
                    {e.realActor && (
                      <span className="text-muted-foreground">
                        {' '}
                        (really {e.realActor.displayName ?? 'a removed person'}, viewing as them)
                      </span>
                    )}
                    {': '}
                    {AUDIT_LABELS[e.action] ?? e.action}
                    {e.target && e.target.id !== e.actor?.id && e.target.name && (
                      <>
                        {' · '}
                        <strong className="font-medium">{e.target.name}</strong>
                      </>
                    )}
                    {repeats.length > 1 && (
                      <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                        ×{repeats.length}
                      </span>
                    )}
                  </span>
                  {(details || e.ipAddress) && (
                    <span className="text-xs text-muted-foreground">
                      {[details, e.ipAddress && `from ${e.ipAddress}`].filter(Boolean).join(' · ')}
                    </span>
                  )}
                  {repeats.length > 1 && (
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer">
                        {repeats.length} times, from {time.format(new Date(oldest.occurredAt))} to{' '}
                        {time.format(new Date(e.occurredAt))}
                      </summary>
                      <ul className="mt-1 grid gap-0.5 pl-2.5">
                        {repeats.map((r) => (
                          <li key={r.id}>{when.format(new Date(r.occurredAt))}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!noKindMatches && log.hasNextPage && (
        <Button
          variant="outline"
          className="justify-self-center"
          disabled={log.isFetchingNextPage}
          onClick={() => void log.fetchNextPage()}
        >
          {log.isFetchingNextPage ? 'Loading…' : 'Show older entries'}
        </Button>
      )}
    </div>
  );
}
