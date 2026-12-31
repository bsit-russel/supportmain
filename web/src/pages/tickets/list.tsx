import type {
  SiteFilterOption,
  TicketPage,
  TicketSort,
  TicketView,
  WorkItemPriority,
} from '@supportmain/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Plus, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormError } from '@/components/auth-layout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { allowsKind, can, canAnywhere, changesTeam, useAccess } from '@/lib/access';
import { api, inBackground } from '@/lib/api';
import { PriorityText } from '@/components/priority-text';
import { timeAgo } from '@/lib/devices';
import { canChange, SORTABLE, updatedAgo, useListPrefs } from '@/lib/list-prefs';
import { navigate, openOnDoubleClick } from '@/lib/navigation';
import {
  CLOSED_STATUSES,
  OPEN_STATUSES,
  PRIORITIES,
  PRIORITY_LABELS,
  SORT_LABELS,
  STATUS_LABELS,
  STATUS_STYLES,
  teamLabel,
  useTeamLabels,
} from '@/lib/tickets';
import { useShortcut } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { useDebounced } from '@/lib/debounce';
import { BulkAssignDialog, BulkResult, useBulkAssign } from './bulk-assign';
import { VipStar } from '@/pages/customers/vip-star';
import {
  CardList,
  companyBeside,
  contactName,
  InboxLayout,
  ListHeader,
  listTemplate,
  TicketTable,
  useColumnWidths,
} from './layouts';
import { MergeDialog, mergeProblem } from './merge-dialog';
import { NewTicketDialog } from './new-ticket';
import { PeekButton, PeekPanel, PeekProvider } from './peek';
import { TagInput } from './tag-input';
import { NewTaskButton } from './tasks';
import { UpcomingPanel } from './upcoming';
import { ViewMenu } from './view-menu';
import { AttachmentFlag } from '@/components/attachment-flag';
import { UNREAD_NUMBER, UnreadNote } from '@/components/unread-note';
import { referenceLabel } from '@/lib/reference';

interface View {
  id: string;
  label: string;
  query: Record<string, string>;
  /** Only shown to people who can assign tickets. */
  assigners?: boolean;
  /** How the view is sorted until the person chooses another way. */
  sort?: TicketSort;
}

/** The ready-made views down the side of the list. */
export const VIEWS: View[] = [
  {
    id: 'mine',
    label: 'My open tickets',
    query: { assignee: 'me', status: OPEN_STATUSES.join(',') },
  },
  { id: 'open', label: 'All open tickets', query: { status: OPEN_STATUSES.join(',') } },
  {
    id: 'unassigned',
    label: 'Unassigned pool',
    query: { team: 'none', assignee: 'none', status: OPEN_STATUSES.join(',') },
    assigners: true,
    // The queue: whoever has waited longest comes first.
    sort: 'oldest',
  },
  {
    id: 'vip',
    label: 'VIP tickets',
    query: { vip: 'true', status: OPEN_STATUSES.join(',') },
  },
  {
    id: 'unknown',
    label: 'Unknown senders',
    query: { unknownSender: 'true', status: OPEN_STATUSES.join(',') },
  },
  { id: 'closed', label: 'Closed', query: { status: CLOSED_STATUSES.join(',') } },
  { id: 'cancelled', label: 'Cancelled', query: { status: 'cancelled' } },
  { id: 'all', label: 'All tickets', query: {} },
];

/** The view in the address (?view=), so Back and shared links keep it. */
function viewFromAddress(): string {
  const id = new URLSearchParams(window.location.search).get('view');
  return VIEWS.some((v) => v.id === id) ? id! : 'mine';
}

function TicketRow({
  ticket,
  labels,
  selected,
  onToggle,
  highlighted = false,
  dense = false,
  template,
}: {
  ticket: TicketView;
  labels: Map<string, string>;
  selected: boolean;
  onToggle: () => void;
  /** The row the j and k shortcuts are on. */
  highlighted?: boolean;
  /** Compact: tighter rows, one line each. */
  dense?: boolean;
  /** The grid columns for a wide screen (see listTemplate). */
  template: string;
}) {
  const open = () => navigate(`/tickets/${ticket.reference}`);
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (highlighted) item.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlighted]);
  const requester = contactName(ticket);
  const company = companyBeside(ticket);
  return (
    <li
      ref={item}
      className={cn(
        'flex items-center hover:bg-accent/50',
        highlighted && 'bg-accent/40 ring-2 ring-ring ring-inset',
      )}
      aria-current={highlighted ? 'true' : undefined}
      onDoubleClick={openOnDoubleClick(`/tickets/${ticket.reference}`)}
    >
      <input
        type="checkbox"
        className="mx-3 size-4 shrink-0"
        aria-label={`Select ticket ${referenceLabel(ticket.reference)}`}
        checked={selected}
        onChange={onToggle}
      />
      <div
        style={{ ['--cols' as string]: template }}
        className={cn(
          'grid min-w-0 flex-1 gap-1 pr-2 text-sm',
          dense ? 'py-1' : 'py-2.5',
          'md:items-center md:gap-2 md:[grid-template-columns:var(--cols)]',
        )}
      >
        <a
          href={`/tickets/${ticket.reference}`}
          onClick={(e) => {
            e.preventDefault();
            open();
          }}
          className={cn(
            'font-mono text-xs hover:text-foreground hover:underline',
            ticket.unread ? UNREAD_NUMBER : 'text-muted-foreground',
          )}
        >
          {referenceLabel(ticket.reference)}
        </a>
        <AttachmentFlag count={ticket.attachmentCount} />
        <PeekButton ticket={ticket} />
        {dense ? (
          // Compact: one line, the name and company sit to the right of the title.
          <span className="flex min-w-0 items-baseline gap-2">
            <span className={cn('min-w-0 shrink truncate', ticket.unread && 'font-bold')}>
              {ticket.subject}
              {ticket.unread && <UnreadNote />}
            </span>
            <span className="min-w-0 shrink-[2] truncate text-xs text-muted-foreground">
              {ticket.requester?.vip && <VipStar className="mr-1 size-3" />}
              {requester}
              {company && ` · ${company}`}
            </span>
          </span>
        ) : (
          <span className="min-w-0">
            <span className={cn('block truncate', ticket.unread && 'font-bold')}>
              {ticket.subject}
              {ticket.unread && <UnreadNote />}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {ticket.requester?.vip && <VipStar className="mr-1 size-3" />}
              {requester}
              {company && ` · ${company}`}
            </span>
          </span>
        )}
        <span>
          <Badge className={STATUS_STYLES[ticket.status]}>{STATUS_LABELS[ticket.status]}</Badge>
        </span>
        <PriorityText ticket={ticket} className="text-xs md:text-sm" />
        <span className="min-w-0 text-xs text-muted-foreground md:text-sm">
          <span className="block truncate">{ticket.assignee?.displayName ?? 'Unassigned'}</span>
          <span className="block truncate">
            {ticket.team ? teamLabel(labels, ticket.team) : 'No team'}
          </span>
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={ticket.updatedAt}>
          {updatedAgo(timeAgo(ticket.updatedAt))}
        </span>
      </div>
    </li>
  );
}

/** The ticket list: ready-made views, search, a priority filter and sorting. */
export function TicketsPage() {
  const access = useAccess();
  const labels = useTeamLabels();
  const assigner = canAnywhere(access.data, 'tickets.assign');
  const views = VIEWS.filter((v) => !v.assigners || assigner);
  const [viewId, setViewId] = useState(viewFromAddress);
  const [text, setText] = useState('');
  const [priority, setPriority] = useState<WorkItemPriority | ''>('');
  const [site, setSite] = useState('');
  const sites = useQuery({
    queryKey: ['ticket-sites'],
    queryFn: () => api<SiteFilterOption[]>('/ticket-sites'),
    staleTime: 60_000,
  });
  const [tags, setTags] = useState<string[]>([]);
  const [sort, setSort] = useState<TicketSort | null>(null);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [assigning, setAssigning] = useState<string[] | null>(null);
  const [merging, setMerging] = useState(false);
  const [peeking, setPeeking] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const list_prefs = useListPrefs();
  const { prefs } = list_prefs;
  const mine = useBulkAssign();
  const me = queryClient.getQueryData<{ user: { id: string } } | null>(['me']);
  const q = useDebounced(text.trim());
  // Selections don't carry over when the filters change.
  const filterKey = JSON.stringify([viewId, q, priority, site, tags, sort]);
  const [seenFilters, setSeenFilters] = useState(filterKey);
  if (seenFilters !== filterKey) {
    setSeenFilters(filterKey);
    setSelected([]);
  }
  const view = views.find((v) => v.id === viewId) ?? views[0]!;
  const effectiveSort = sort ?? view.sort ?? 'newest';
  const isTable = prefs.layout === 'table';
  const listWidths = useColumnWidths(prefs.widths, (widths) => list_prefs.change({ widths }));
  const template = listTemplate(listWidths.width);
  const editable = (t: TicketView) =>
    (allowsKind(access.data, 'edit', t.kind) || changesTeam(access.data, t.team?.id)) &&
    canChange(
      t,
      (team) => can(access.data, 'tickets.work', team) || changesTeam(access.data, team),
      assigner,
      me?.user.id,
    );

  // Keyboard shortcuts: c, /, j, k and Enter.
  const searchBox = useRef<HTMLInputElement>(null);
  const [row, setRow] = useState(-1);
  useShortcut('new-ticket', () => setCreating(true));
  useShortcut('search', () => searchBox.current?.focus());
  // "g then u" and the menu link change the view in the address while this page is open.
  useEffect(() => {
    const onAddress = () => {
      setViewId(viewFromAddress());
      setSelected([]);
    };
    window.addEventListener('popstate', onAddress);
    return () => window.removeEventListener('popstate', onAddress);
  }, []);

  const chooseView = (id: string) => {
    setViewId(id);
    setSelected([]);
    window.history.replaceState(null, '', `/tickets?view=${id}`);
  };

  const query: Record<string, string> = { ...view.query };
  if (q) query.q = q;
  if (priority) query.priority = priority;
  if (site) query.site = site;
  if (tags.length) query.tag = tags.join(',');
  if (isTable && prefs.sortColumn) {
    query.sortColumn = prefs.sortColumn;
    query.sortDir = prefs.sortDir;
  } else if (effectiveSort !== 'newest') query.sort = effectiveSort;
  if (prefs.vipFirst && ['card', 'table', 'inbox'].includes(prefs.layout)) query.vipFirst = 'true';

  const list = useInfiniteQuery({
    queryKey: ['tickets', query],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams(query);
      if (pageParam) params.set('offset', pageParam);
      const qs = params.toString();
      return api<TicketPage>(`/tickets${qs ? `?${qs}` : ''}`);
    },
    getNextPageParam: (last) => last.next,
  });
  // The time left in each priority is worked out by the server, so the list asks again
  // about once a minute. It is marked as background so it never counts as activity.
  const refetchList = list.refetch;
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) void inBackground(() => refetchList());
    }, 60_000);
    return () => clearInterval(id);
  }, [refetchList]);
  const tickets = list.data?.pages.flatMap((p) => p.tickets) ?? [];
  // The j/k row points at a place in the list, so it starts again when the list's filters,
  // order or layout change (otherwise it would sit on, and in Inbox show, another ticket).
  const rowKey = JSON.stringify([query, prefs.layout]);
  const [seenRowKey, setSeenRowKey] = useState(rowKey);
  if (seenRowKey !== rowKey) {
    setSeenRowKey(rowKey);
    setRow(-1);
  }
  useShortcut('next', () =>
    setRow((r) =>
      Math.min((prefs.layout === 'inbox' ? Math.max(r, 0) : r) + 1, tickets.length - 1),
    ),
  );
  useShortcut('previous', () => setRow((r) => Math.max(r - 1, 0)));
  useShortcut('open', () => {
    // Inbox always shows a ticket (the first until j or k is pressed).
    const t = tickets[prefs.layout === 'inbox' ? Math.max(row, 0) : row];
    if (t) navigate(`/tickets/${t.reference}`);
  });
  useShortcut('peek', () => {
    const t = tickets[prefs.layout === 'inbox' ? Math.max(row, 0) : row];
    // Inbox already shows the conversation beside the list.
    if (t && prefs.layout !== 'inbox')
      setPeeking((cur) => (cur === t.reference ? null : t.reference));
  });
  // Only tickets still on screen stay selected.
  const shown = new Set(tickets.map((t) => t.reference));
  const chosen = selected.filter((r) => shown.has(r));
  const toggle = (reference: string) =>
    setSelected((cur) =>
      cur.includes(reference) ? cur.filter((r) => r !== reference) : [...cur, reference],
    );
  const allChosen = tickets.length > 0 && chosen.length === tickets.length;
  const chosenTickets = tickets.filter((t) => chosen.includes(t.reference));
  const mergeReason = mergeProblem(chosenTickets);

  return (
    <PeekProvider value={prefs.layout === 'inbox' ? null : setPeeking}>
      <div className="grid flex-1 content-start gap-4 p-2.5 sm:p-4 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-xl font-semibold">
              Tickets
              <span className="ml-2 text-base font-normal text-muted-foreground">{view.label}</span>
            </h1>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setCreating(true)}>
                <Plus /> New ticket
              </Button>
              <NewTaskButton />
              <ViewMenu
                prefs={prefs}
                onChange={list_prefs.change}
                lists={views.map((v) => ({ id: v.id, label: v.label }))}
                listId={view.id}
                onChooseList={chooseView}
              />
            </div>
          </div>

          {/* A row that wraps: however many filters show, none is squeezed past its own width. */}
          <div className="grid gap-2 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-end">
            <div className="relative lg:min-w-64 lg:flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
              <Input
                aria-label="Search tickets"
                placeholder="Search subject, conversation, requester or ticket number"
                className="pl-8"
                ref={searchBox}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </div>
            <div className="grid min-w-0 grid-cols-1 lg:w-56">
              <TagInput label="Tags" value={tags} onChange={setTags} allowNew={false} />
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-1 lg:w-40">
              <Label htmlFor="ticket-priority" className="sr-only">
                Priority
              </Label>
              <Select
                id="ticket-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value as WorkItemPriority | '')}
              >
                <option value="">Any priority</option>
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {PRIORITY_LABELS[p]}
                  </option>
                ))}
              </Select>
            </div>
            {(sites.data?.length ?? 0) > 0 && (
              <div className="grid min-w-0 grid-cols-1 gap-1 lg:w-44">
                <Label htmlFor="ticket-site" className="sr-only">
                  Site
                </Label>
                <Select id="ticket-site" value={site} onChange={(e) => setSite(e.target.value)}>
                  <option value="">Any site</option>
                  {sites.data!.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.companyName} · {s.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <div className={cn('grid min-w-0 grid-cols-1 gap-1 lg:w-44', isTable && 'hidden')}>
              <Label htmlFor="ticket-sort" className="sr-only">
                Sort
              </Label>
              <Select
                id="ticket-sort"
                value={effectiveSort}
                onChange={(e) => setSort(e.target.value as TicketSort)}
              >
                {(Object.keys(SORT_LABELS) as TicketSort[]).map((s) => (
                  <option key={s} value={s}>
                    {SORT_LABELS[s]}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <FormError error={list.error} />
          <FormError error={list_prefs.error} />
          {list.isPending || !list_prefs.loaded ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : tickets.length === 0 ? (
            <p className="rounded-md border p-4 text-center text-sm text-muted-foreground">
              {q ? 'No tickets match your search.' : 'No tickets here.'}
            </p>
          ) : (
            <div className="grid gap-2">
              <div className="flex min-h-9 flex-wrap items-center gap-2 text-sm">
                <label className="inline-flex items-center gap-2 text-muted-foreground">
                  <input
                    type="checkbox"
                    className="size-4"
                    checked={allChosen}
                    onChange={() => setSelected(allChosen ? [] : tickets.map((t) => t.reference))}
                  />
                  {chosen.length ? `${chosen.length} selected` : 'Select all shown'}
                </label>
                {chosen.length > 0 && (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={mine.isPending || !me?.user}
                      onClick={() => mine.mutate({ tickets: chosen, assigneeUserId: me!.user.id })}
                    >
                      Assign to me
                    </Button>
                    {assigner && (
                      <Button size="sm" variant="outline" onClick={() => setAssigning(chosen)}>
                        Assign to…
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={mergeReason !== null}
                      title={mergeReason ?? 'Merge the ticked tickets into one'}
                      onClick={() => setMerging(true)}
                    >
                      Merge…
                    </Button>
                    {chosen.length > 1 && mergeReason && (
                      <span className="text-xs text-muted-foreground">{mergeReason}</span>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
                      Clear
                    </Button>
                  </>
                )}
              </div>
              {prefs.layout === 'card' && (
                <CardList
                  tickets={tickets}
                  labels={labels}
                  selected={chosen}
                  onToggle={toggle}
                  row={row}
                  editable={editable}
                />
              )}
              {(prefs.layout === 'classic' || prefs.layout === 'compact') && (
                <div className="overflow-hidden rounded-md border">
                  <ListHeader template={template} startResize={listWidths.startResize} />
                  <ul className="divide-y" aria-label="Tickets">
                    {tickets.map((t, i) => (
                      <TicketRow
                        template={template}
                        key={t.id}
                        highlighted={i === row}
                        dense={prefs.layout === 'compact'}
                        ticket={t}
                        labels={labels}
                        selected={chosen.includes(t.reference)}
                        onToggle={() => toggle(t.reference)}
                      />
                    ))}
                  </ul>
                </div>
              )}
              {isTable && (
                <TicketTable
                  tickets={tickets}
                  labels={labels}
                  selected={chosen}
                  onToggle={toggle}
                  row={row}
                  editable={editable}
                  prefs={prefs}
                  allChosen={allChosen}
                  onToggleAll={() => setSelected(allChosen ? [] : tickets.map((t) => t.reference))}
                  onColumns={(columns) => list_prefs.change({ columns })}
                  onWidths={(widths) => list_prefs.change({ widths })}
                  onSort={(key) => {
                    const column = SORTABLE[key];
                    if (!column) return;
                    const dates = ['created', 'updated', 'closed', 'due', 'scheduled'];
                    list_prefs.change(
                      prefs.sortColumn === column
                        ? { sortDir: prefs.sortDir === 'asc' ? 'desc' : 'asc' }
                        : { sortColumn: column, sortDir: dates.includes(column) ? 'desc' : 'asc' },
                    );
                  }}
                />
              )}
              {prefs.layout === 'inbox' && (
                <InboxLayout
                  tickets={tickets}
                  labels={labels}
                  selected={chosen}
                  onToggle={toggle}
                  row={row}
                  editable={editable}
                  onPick={setRow}
                />
              )}
            </div>
          )}
          {list.hasNextPage && (
            <Button
              variant="outline"
              className="justify-self-center"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {list.isFetchingNextPage ? 'Loading…' : 'Show more'}
            </Button>
          )}
          <FormError error={mine.error} />
          {merging && (
            <MergeDialog
              tickets={chosenTickets}
              onClose={() => setMerging(false)}
              onDone={() => setSelected([])}
            />
          )}
          {creating && <NewTicketDialog onClose={() => setCreating(false)} />}
          {assigning && (
            <BulkAssignDialog
              tickets={assigning}
              onClose={() => setAssigning(null)}
              onDone={() => setSelected([])}
            />
          )}
          {mine.data && (
            <Dialog
              title="Assign to me"
              onClose={() => {
                mine.reset();
                setSelected([]);
              }}
            >
              <BulkResult
                result={mine.data}
                onClose={() => {
                  mine.reset();
                  setSelected([]);
                }}
              />
            </Dialog>
          )}
        </div>
        <UpcomingPanel className="xl:sticky xl:top-4 xl:self-start" />
        {peeking && (
          <PeekPanel reference={peeking} labels={labels} onClose={() => setPeeking(null)} />
        )}
      </div>
    </PeekProvider>
  );
}
