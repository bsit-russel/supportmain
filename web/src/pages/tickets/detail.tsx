import type {
  MeResponse,
  TicketChange,
  TicketView,
  UpdateTicketRequest,
  WorkItemPriority,
  WorkItemStatus,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { FormError } from '@/components/auth-layout';
import { Badge } from '@/components/ui/badge';
import { SaveBar } from '@/components/save-bar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { allowsKind, can, canAnywhere, changesTeam, useAccess } from '@/lib/access';
import { api, ApiError } from '@/lib/api';
import { timeAgo } from '@/lib/devices';
import { fromLocalInput, toLocalInput } from '@/lib/reminders';
import { navigate } from '@/lib/navigation';
import {
  CLOSED_STATUSES,
  PRIORITIES,
  PRIORITY_LABELS,
  STATUSES,
  STATUS_LABELS,
  STATUS_STYLES,
  teamLabel,
  useTeamLabels,
  useTicketTypes,
} from '@/lib/tickets';
import { cn } from '@/lib/utils';
import { EmailSender } from './email-sender';
import { Conversation } from './conversation';
import { useShortcut } from '@/lib/shortcuts';
import { presenceMessage, useTicketPresence } from '@/lib/realtime';
import { AssignForm, EscalateForm, ScheduleForm, useCanAssign } from './assign';
import { TagInput } from './tag-input';
import { AttachmentsPanel } from './attachments-panel';
import { TimePanel } from './time-panel';
import {
  NO_WATCHER_CHANGES,
  saveWatchers,
  watcherKey,
  Watchers,
  type WatcherDraft,
} from './watchers';
import { formatBooking } from './upcoming';
import { AttachmentFlag } from '@/components/attachment-flag';
import { referenceLabel } from '@/lib/reference';
import { SlaDetail } from '@/components/sla-chip';
import { KindBadge, KIND_LABELS, isKindTag } from '@/components/kind-badge';
import { VipStar } from '@/pages/customers/vip-star';
import { CompanyPicker, ContactsChooser } from './project-customer';
import { PlanSection } from './plan';
import { SitePicker } from './site-picker';

const when = new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

/** What changed, in a short plain sentence. */
export function describeChange(c: TicketChange): string {
  const name = (v: unknown) =>
    v && typeof v === 'object' && 'name' in v ? String((v as { name: unknown }).name) : 'nothing';
  switch (c.change) {
    case 'created':
      return 'created the ticket';
    case 'status':
      return `changed the status from ${STATUS_LABELS[c.from as WorkItemStatus]} to ${STATUS_LABELS[c.to as WorkItemStatus]}`;
    case 'priority':
      return `changed the priority from ${PRIORITY_LABELS[c.from as WorkItemPriority]} to ${PRIORITY_LABELS[c.to as WorkItemPriority]}`;
    case 'subject':
      return `changed the subject to “${String(c.to)}”`;
    case 'type':
      return c.to ? `set the type to ${name(c.to)}` : 'cleared the type';
    case 'requester':
      return `changed the requester to ${name(c.to)}`;
    case 'company':
      return `changed the company to ${name(c.to)}`;
    case 'site':
      return c.to ? `set the site to ${name(c.to)}` : 'cleared the site';
    case 'contacts': {
      const names = (v: unknown) => (v as { name: string }[]).map((x) => x.name).join(', ');
      const added = c.to as unknown[];
      const removed = c.from as unknown[];
      return [
        added.length ? `added ${names(added)}` : '',
        removed.length ? `removed ${names(removed)}` : '',
      ]
        .filter(Boolean)
        .join(' and ')
        .concat(' as mail contacts');
    }
    case 'cc': {
      const added = Number(c.to);
      const removed = Number(c.from);
      const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
      return [
        added ? `copied in ${people(added)}` : '',
        removed ? `took ${people(removed)} off the copied list` : '',
      ]
        .filter(Boolean)
        .join(' and ');
    }
    case 'merge':
    case 'plan':
      return String(c.to).replace(/^./, (x) => x.toLowerCase());
    case 'team':
      return c.to ? `moved it to ${name(c.to)}` : 'sent it to the Unassigned pool';
    case 'assignee':
      return c.to ? `assigned it to ${name(c.to)}` : 'unassigned it';
    case 'due':
      return c.to
        ? `set the due date to ${when.format(new Date(String(c.to)))}`
        : 'cleared the due date';
    case 'tags': {
      const added = c.to as string[];
      const removed = c.from as string[];
      return [
        added.length ? `added ${added.join(', ')}` : '',
        removed.length ? `removed ${removed.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' and ')
        .concat(' as tags');
    }
    case 'scheduled': {
      const b = c.to as { start: string; end: string } | null;
      return b ? `scheduled it for ${formatBooking(b.start, b.end)}` : 'cleared the schedule';
    }
    case 'escalated':
      return 'escalated it back to the team';
    case 'watcher':
      return c.to ? `added ${name(c.to)} as a watcher` : `removed ${name(c.from)} as a watcher`;
    case 'time': {
      const minutes = (v: unknown) => (v as { minutes: number }).minutes;
      if (!c.from) return `logged ${minutes(c.to)} min`;
      if (!c.to) return `removed ${minutes(c.from)} min of logged time`;
      return `changed logged time from ${minutes(c.from)} to ${minutes(c.to)} min`;
    }
  }
}

/** Who changed what. Folded away at first: agents rarely need it, so it loads when opened. */
function History({ ticket }: { ticket: TicketView }) {
  const [open, setOpen] = useState(false);
  const history = useQuery({
    queryKey: ['tickets', ticket.reference, 'history'],
    queryFn: () => api<TicketChange[]>(`/tickets/${ticket.reference}/history`),
    enabled: open,
  });
  return (
    <details
      className="group grid gap-2"
      aria-label="History"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold select-none">History</summary>
      <ol className="mt-2 grid gap-1 text-sm">
        {[...(history.data ?? [])].reverse().map((c) => (
          <li key={c.id} className="flex justify-between gap-2">
            <span>
              <strong className="font-medium">{c.actor?.displayName ?? 'SupportMain'}</strong>{' '}
              {describeChange(c)}
            </span>
            <span
              className="shrink-0 text-xs text-muted-foreground"
              title={when.format(new Date(c.occurredAt))}
            >
              {timeAgo(c.occurredAt)}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function Properties({
  ticket,
  me,
  readOnly,
}: {
  ticket: TicketView;
  me: MeResponse;
  /** Viewing another team's ticket: everything shows, nothing can be changed. */
  readOnly: boolean;
}) {
  const queryClient = useQueryClient();
  const access = useAccess();
  const types = useTicketTypes();
  const labels = useTeamLabels();
  const [watcherDraft, setWatcherDraft] = useState<WatcherDraft>(NO_WATCHER_CHANGES);
  // The company chosen in the draft, for its name (the draft only keeps its ID).
  const [pickedCompany, setPickedCompany] = useState<{ id: string; name: string } | null>(null);
  const watchersChanged =
    watcherDraft.add.length > 0 || watcherDraft.remove.length > 0 || watcherDraft.self !== null;
  const update = useMutation({
    mutationFn: async (body: UpdateTicketRequest) => {
      // Watchers first, then the properties (a resolution leaves the page).
      if (watchersChanged) {
        const pending = watcherDraft;
        try {
          await saveWatchers(ticket.reference, me.user.id, pending);
        } finally {
          await queryClient.invalidateQueries({ queryKey: watcherKey(ticket.reference) });
          await queryClient.invalidateQueries({
            queryKey: ['tickets', ticket.reference, 'history'],
          });
        }
        setWatcherDraft(NO_WATCHER_CHANGES);
      }
      if (Object.keys(body).length === 0) return null;
      // Contacts are checked against the ticket's company, so it goes with them.
      const sent =
        body.contactIds !== undefined && body.companyId === undefined && ticket.company
          ? { ...body, companyId: ticket.company.id }
          : body;
      return api<TicketView>(`/tickets/${ticket.reference}`, {
        method: 'PATCH',
        body: JSON.stringify(sent),
      });
    },
    onSuccess: (updated, sent) => {
      setDraft({});
      if (!updated) return queryClient.invalidateQueries({ queryKey: ['tickets'] });
      queryClient.setQueryData(['tickets', ticket.reference], updated);
      // Resolving or closing a ticket leaves nothing to do on its page: back to the list.
      // (Changing only the tags of one that was already closed stays here.)
      if (sent.status && CLOSED_STATUSES.includes(updated.status)) navigate('/tickets');
      return queryClient.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
  // Changes to the properties wait for the Save button, so a stray click can't change the
  // priority (and with it the SLA) by accident.
  const [savedDraft, setDraft] = useState<UpdateTicketRequest>({});
  const original: Partial<Record<keyof UpdateTicketRequest, unknown>> = {
    status: ticket.status,
    priority: ticket.priority,
    typeId: ticket.type?.id ?? null,
    dueAt: ticket.dueAt,
    tags: ticket.tags,
    companyId: ticket.company?.id ?? null,
    contactIds: ticket.contacts.map((c) => c.id),
    siteId: ticket.site?.id ?? null,
  };
  // Tags compare as sets, and the kind's own tag is ignored (the server keeps it in step).
  const ownTags = (tags: unknown) =>
    JSON.stringify(
      (tags as string[])
        .filter((t) => !isKindTag(t))
        .map((t) => t.toLowerCase())
        .sort(),
    );
  // Contacts compare as sets too.
  const idSet = (ids: unknown) => JSON.stringify([...(ids as string[])].sort());
  const sameAsTicket = (key: keyof UpdateTicketRequest, value: unknown) =>
    key === 'dueAt'
      ? toLocalInput(value ? String(value) : null) === toLocalInput(ticket.dueAt)
      : key === 'tags'
        ? ownTags(value) === ownTags(ticket.tags)
        : key === 'contactIds'
          ? idSet(value) === idSet(original.contactIds)
          : JSON.stringify(value) === JSON.stringify(original[key]);
  // The ticket can refresh under an open draft (a reply, a colleague's change). Keep what is
  // still different from it, so a draft is never lost to a refresh and never "changes" a
  // value that already matches.
  const draft = Object.fromEntries(
    Object.entries(savedDraft).filter(
      ([key, value]) => !sameAsTicket(key as keyof UpdateTicketRequest, value),
    ),
  ) as UpdateTicketRequest;
  const dirty = (Object.keys(draft).length > 0 || watchersChanged) && !readOnly;
  const change = <K extends keyof UpdateTicketRequest>(key: K, value: UpdateTicketRequest[K]) =>
    setDraft((d) => {
      const next = { ...d, [key]: value };
      if (sameAsTicket(key, value)) delete next[key];
      return next;
    });
  const take = useMutation({
    mutationFn: () =>
      api<TicketView>(`/tickets/${ticket.reference}/assign`, {
        method: 'POST',
        body: JSON.stringify({ assigneeUserId: me.user.id }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tickets'] }),
  });
  const canAssign = useCanAssign(ticket.team?.id ?? null);
  const [assigning, setAssigning] = useState(false);
  const [escalating, setEscalating] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  useShortcut('assign', () => {
    if (!readOnly && canAssign) setAssigning(true);
  });
  // Anything unassigned can be taken by someone who works its team, by C-level and global
  // admins, and (for the Unassigned pool) by anyone who assigns tickets.
  const canTake =
    !ticket.assignee &&
    (access.data?.globalAdmin === true ||
      access.data?.cLevel === true ||
      (ticket.team !== null
        ? can(access.data, 'tickets.work', ticket.team.id)
        : canAnywhere(access.data, 'tickets.assign')));

  // A ticket's kind is fixed once made: a project ticket's type can't change, and a service
  // ticket is never offered the Project type.
  const isProject = ticket.kind === 'project';
  const serviceTypes = (types.data ?? []).filter((t) => !t.project);
  const shownCompany =
    draft.companyId !== undefined && draft.companyId !== ticket.company?.id
      ? (pickedCompany ?? ticket.company)
      : ticket.company;
  const shownContacts = draft.contactIds ?? ticket.contacts.map((c) => c.id);

  return (
    <section className="grid gap-2.5" aria-label="Properties">
      <Field label="Status">
        <Select
          aria-label="Status"
          value={draft.status ?? ticket.status}
          disabled={update.isPending || readOnly}
          onChange={(e) => {
            const next = e.target.value as WorkItemStatus;
            // Cancelling can't be undone, so it asks first.
            if (next === 'cancelled') setCancelling(true);
            else change('status', next);
          }}
        >
          {/* Reopened is set by a customer's reply, never picked: shown while it is current. */}
          {ticket.status === 'reopened' && (
            <option value="reopened">{STATUS_LABELS.reopened}</option>
          )}
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABELS[s]}
            </option>
          ))}
          <option value="cancelled">{STATUS_LABELS.cancelled}</option>
        </Select>
        {cancelling && <CancelTicket ticket={ticket} onKeep={() => setCancelling(false)} />}
      </Field>
      <Field label="Priority">
        <Select
          aria-label="Priority"
          value={draft.priority ?? ticket.priority}
          disabled={update.isPending || readOnly}
          onChange={(e) => change('priority', e.target.value as WorkItemPriority)}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABELS[p]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Type">
        {isProject ? (
          <span className="text-sm" aria-label="Type">
            {ticket.type?.name ?? 'Project'}
          </span>
        ) : (
          <Select
            aria-label="Type"
            value={draft.typeId === undefined ? (ticket.type?.id ?? '') : (draft.typeId ?? '')}
            disabled={update.isPending || readOnly}
            onChange={(e) => e.target.value && change('typeId', e.target.value)}
          >
            {/* Older tickets may have no type; a type can't be cleared once chosen. */}
            {!ticket.type && <option value="">Not set</option>}
            {ticket.type && !serviceTypes.some((t) => t.id === ticket.type!.id) && (
              <option value={ticket.type.id}>{ticket.type.name} (retired)</option>
            )}
            {serviceTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label="Assigned to">
        <span className="text-sm">
          {ticket.assignee?.displayName ?? 'Nobody yet'}
          {' · '}
          {ticket.team
            ? teamLabel(labels, ticket.team)
            : ticket.assignee
              ? 'No team'
              : 'Unassigned pool'}
        </span>
        {ticket.scheduledStart && ticket.scheduledEnd && (
          <span className="text-sm text-muted-foreground">
            Scheduled {formatBooking(ticket.scheduledStart, ticket.scheduledEnd)}
            {ticket.scheduleOnSite && ticket.site && ` (on-site visit at ${ticket.site.name})`}
          </span>
        )}
        {readOnly ? null : assigning ? (
          <AssignForm ticket={ticket} onDone={() => setAssigning(false)} />
        ) : scheduling ? (
          <ScheduleForm ticket={ticket} onDone={() => setScheduling(false)} />
        ) : escalating ? (
          <EscalateForm ticket={ticket} onDone={() => setEscalating(false)} />
        ) : (
          <div className="flex flex-wrap gap-2">
            {canTake && (
              <Button variant="outline" disabled={take.isPending} onClick={() => take.mutate()}>
                Take it
              </Button>
            )}
            {canAssign && (
              <Button variant="outline" onClick={() => setAssigning(true)}>
                {ticket.assignee ? 'Reassign…' : 'Assign…'}
              </Button>
            )}
            {ticket.assignee?.id === me.user.id && (
              <Button variant="outline" onClick={() => setScheduling(true)}>
                Schedule…
              </Button>
            )}
            {ticket.assignee && (ticket.assignee.id === me.user.id || canAssign) && (
              <Button variant="outline" onClick={() => setEscalating(true)}>
                Escalate…
              </Button>
            )}
          </div>
        )}
        <FormError error={take.error} />
      </Field>
      <Field label="Watchers">
        <Watchers
          ticket={ticket}
          draft={watcherDraft}
          onDraft={setWatcherDraft}
          readOnly={readOnly}
        />
      </Field>
      {isProject && (
        <>
          <Field label="Company">
            {readOnly ? (
              <span className="text-sm">{ticket.company?.name ?? 'None'}</span>
            ) : (
              <>
                {shownCompany && <span className="text-sm">{shownCompany.name}</span>}
                {!shownCompany && (
                  <span className="text-sm text-muted-foreground">Not chosen yet</span>
                )}
                <CompanyPicker
                  label="Change company"
                  value={shownCompany}
                  onPick={(c) => {
                    setPickedCompany(c);
                    change('companyId', c.id);
                    // The site belongs to the old customer; the server settles it on Save.
                    change('siteId', ticket.site?.id ?? null);
                    // Contacts belong to the company: a new company starts with none.
                    change(
                      'contactIds',
                      c.id === ticket.company?.id ? ticket.contacts.map((x) => x.id) : [],
                    );
                  }}
                />
              </>
            )}
          </Field>
          <Field label="Mail contacts">
            {readOnly || !shownCompany ? (
              ticket.contacts.length ? (
                <ul className="grid gap-0.5 text-sm">
                  {ticket.contacts.map((c) => (
                    <li key={c.id} className="break-words">
                      {c.displayName ?? c.email}
                      {c.displayName && (
                        <span className="block text-xs break-all text-muted-foreground">
                          {c.email}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-sm text-muted-foreground">None</span>
              )
            ) : (
              <ContactsChooser
                companyId={shownCompany.id}
                value={shownContacts}
                current={ticket.contacts}
                disabled={update.isPending}
                onChange={(ids) => change('contactIds', ids)}
              />
            )}
          </Field>
        </>
      )}
      {(!isProject || ticket.requester) && (
        <Field label="Requester">
          {ticket.requester ? (
            <span className="text-sm">
              {ticket.requester.displayName && (
                <span className="block">
                  {ticket.requester.vip && <VipStar className="mr-1 size-3.5" />}
                  {ticket.requester.displayName}
                </span>
              )}
              <span className="block break-all text-muted-foreground">
                {!ticket.requester.displayName && ticket.requester.vip && (
                  <VipStar className="mr-1 size-3.5" />
                )}
                {ticket.requester.email}
              </span>
              {ticket.requester.company && (
                <span className="block text-muted-foreground">{ticket.requester.company.name}</span>
              )}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">None</span>
          )}
        </Field>
      )}
      <Field label="Site">
        <SitePicker
          ticket={ticket}
          value={draft.siteId === undefined ? (ticket.site?.id ?? null) : draft.siteId}
          disabled={update.isPending || readOnly || draft.companyId !== undefined}
          onChange={(id) => change('siteId', id)}
        />
      </Field>
      {ticket.kind === 'project' ? (
        <Field label="Due">
          <Input
            type="datetime-local"
            aria-label="Due date and time"
            value={toLocalInput(draft.dueAt !== undefined ? draft.dueAt : ticket.dueAt)}
            disabled={update.isPending || readOnly}
            onChange={(e) => change('dueAt', fromLocalInput(e.target.value))}
          />
        </Field>
      ) : (
        ticket.sla && (
          <Field label="SLA">
            <SlaDetail sla={ticket.sla} />
          </Field>
        )
      )}
      <Field label="Tags">
        <TagInput
          label="Tags"
          // Project or Service is added by the kind and can't be removed (reporting depends on it).
          value={(draft.tags ?? ticket.tags).filter((t) => !isKindTag(t))}
          fixed={[KIND_LABELS[ticket.kind]]}
          disabled={update.isPending || readOnly}
          onChange={(tags) => change('tags', tags)}
        />
      </Field>
      <FormError error={update.error} />
      <SaveBar
        dirty={dirty}
        pending={update.isPending}
        saved={update.isSuccess}
        onSave={() => update.mutate(draft)}
        onUndo={() => {
          setDraft({});
          setPickedCompany(null);
          setWatcherDraft(NO_WATCHER_CHANGES);
        }}
      />
      <p className="text-xs text-muted-foreground">
        Created {when.format(new Date(ticket.createdAt))}
        <br />
        Updated {timeAgo(ticket.updatedAt)}
      </p>
    </section>
  );
}

/**
 * Asks before setting a ticket to Cancelled (for tickets logged by mistake or as tests): its customer details are
 * removed and it leaves searches and reports for good.
 */
function CancelTicket({ ticket, onKeep }: { ticket: TicketView; onKeep: () => void }) {
  const queryClient = useQueryClient();
  const cancel = useMutation({
    mutationFn: () => api<TicketView>(`/tickets/${ticket.reference}/cancel`, { method: 'POST' }),
    onSuccess: () => {
      // Like resolving, cancelling leaves nothing to do on the ticket: back to the list.
      navigate('/tickets');
      return queryClient.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
  return (
    <div className="grid gap-2 rounded-md border border-destructive/50 p-2">
      <p className="text-sm">
        Cancel this ticket? Use this for tickets logged by mistake or as a test. The customer
        details are removed, it disappears from searches and reports, and it can’t be undone.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          className="bg-destructive text-white hover:bg-destructive/90"
          disabled={cancel.isPending}
          onClick={() => cancel.mutate()}
        >
          {cancel.isPending ? 'Cancelling…' : 'Yes, cancel ticket'}
        </Button>
        <Button variant="outline" onClick={onKeep}>
          Keep it
        </Button>
      </div>
      <FormError error={cancel.error} />
    </div>
  );
}

/** One ticket: the conversation in the middle, its properties, time and history beside it. */
export function TicketDetailPage({ reference, me }: { reference: string; me: MeResponse }) {
  const access = useAccess();
  const ticket = useQuery({
    queryKey: ['tickets', reference],
    queryFn: () => api<TicketView>(`/tickets/${encodeURIComponent(reference)}`),
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
  const others = useTicketPresence(ticket.data?.id ?? '', me.user.id, ticket.data !== undefined);
  const goBack = () => {
    if (window.history.length > 1) window.history.back();
    else navigate('/tickets');
  };
  useShortcut('back', goBack);
  const crowd = presenceMessage(others);
  const back = (
    <a
      href="/tickets"
      onClick={(e) => {
        e.preventDefault();
        goBack();
      }}
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" /> Tickets
    </a>
  );

  if (ticket.isPending) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  if (ticket.error) {
    return (
      <div className="grid gap-2 p-4">
        {back}
        <FormError error={ticket.error} />
      </div>
    );
  }
  const t = ticket.data;
  // Every level can view every ticket, but only the ticket's own team (and its assignee, and
  // assigners for the pool) can change it, plus groups
  // given Change on that team's tickets.
  const canWork =
    !t.mergedInto &&
    (changesTeam(access.data, t.team?.id) ||
      (allowsKind(access.data, 'edit', t.kind) &&
        (t.team
          ? can(access.data, 'tickets.work', t.team.id)
          : t.assignee?.id === me.user.id || canAnywhere(access.data, 'tickets.assign'))));
  return (
    <div className="grid gap-2.5 p-2.5 sm:p-4">
      {back}
      {crowd && (
        <p
          role="status"
          className="rounded-md border border-amber-300 bg-amber-50 px-2 py-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50"
        >
          {crowd}
        </p>
      )}
      <header className="grid gap-1">
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span className="font-mono">{referenceLabel(t.reference)}</span>
          <AttachmentFlag count={t.attachmentCount} />
          <KindBadge kind={t.kind} />
          <Badge className={STATUS_STYLES[t.status]}>{STATUS_LABELS[t.status]}</Badge>
          {t.type && <span>· {t.type.name}</span>}
        </div>
        <h1 className={cn('text-xl font-semibold break-words')}>{t.subject}</h1>
      </header>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
          {t.kind === 'project' && <PlanSection ticket={t} userId={me.user.id} />}
          <Conversation ticket={t} readOnly={!canWork} />
          {/* History is for team leads and up over the ticket's team. */}
          {(t.team
            ? can(access.data, 'reports.view', t.team.id)
            : canAnywhere(access.data, 'reports.view')) && <History ticket={t} />}
        </div>
        <aside className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4 lg:sticky lg:top-0 lg:max-h-[calc(100svh-6rem)] lg:self-start lg:overflow-y-auto lg:border-l lg:pl-4">
          {t.mergedInto && (
            <p role="status" className="rounded-md border bg-muted/50 p-2 text-sm">
              This ticket was merged into{' '}
              <a
                href={`/tickets/${t.mergedInto.reference}`}
                className="font-mono underline"
                onClick={(e) => {
                  e.preventDefault();
                  navigate(`/tickets/${t.mergedInto!.reference}`);
                }}
              >
                {referenceLabel(t.mergedInto.reference)}
              </a>
              . Its messages, time and watchers moved there, and it can no longer be changed.
            </p>
          )}
          {t.status === 'cancelled' ? (
            <p role="status" className="rounded-md border bg-muted/50 p-2 text-sm">
              This ticket was cancelled. Its customer details were removed, it is left out of
              searches and reports, and it can no longer be changed.
            </p>
          ) : (
            <>
              {!canWork && !t.mergedInto && (
                <p role="status" className="rounded-md border bg-muted/50 p-2 text-sm">
                  You can view this ticket, but only its team can change it.
                </p>
              )}
              <EmailSender
                ticket={t}
                canWork={canWork}
                canManageCustomers={canAnywhere(access.data, 'customers.manage')}
                canMarkSpam={access.data?.markSpam === true}
              />
              <Properties key={t.id} ticket={t} me={me} readOnly={!canWork} />
              <AttachmentsPanel ticket={t} />
              {canWork && <TimePanel ticket={t} userId={me.user.id} />}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
