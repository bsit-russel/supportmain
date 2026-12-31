import type {
  TicketColumn,
  TicketListPrefs,
  TicketView,
  WorkItemPriority,
  WorkItemStatus,
} from '@supportmain/shared';
import { useUnsavedGuard } from '@/lib/unsaved';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ExternalLink, Save, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { timeAgo } from '@/lib/devices';
import {
  COLUMN_LABELS,
  clampWidth,
  COLUMNS,
  dateTime,
  LIST_COLUMNS,
  MAX_COLUMNS,
  REQUIRED_COLUMNS,
  SORTABLE,
  toggleColumn,
  updatedAgo,
  widthOf,
} from '@/lib/list-prefs';
import { navigate, openOnDoubleClick } from '@/lib/navigation';
import { AttachmentFlag } from '@/components/attachment-flag';
import { referenceLabel } from '@/lib/reference';
import { formatMinutes } from '@/lib/time';
import { KindBadge } from '@/components/kind-badge';
import { UNREAD_NUMBER, UnreadNote } from '@/components/unread-note';
import { PriorityText } from '@/components/priority-text';
import { ProgressBar } from '@/components/progress-bar';
import {
  PRIORITIES,
  PRIORITY_LABELS,
  STATUS_LABELS,
  STATUS_STYLES,
  STATUSES,
  teamLabel,
} from '@/lib/tickets';
import { cn } from '@/lib/utils';
import { VipStar } from '@/pages/customers/vip-star';
import { Conversation } from './conversation';
import { PeekButton } from './peek';

export interface LayoutProps {
  tickets: TicketView[];
  labels: Map<string, string>;
  selected: string[];
  onToggle: (reference: string) => void;
  /** The row the j and k shortcuts are on. */
  row: number;
  /** Whether the signed-in person may change this ticket (their own team's, or theirs). */
  editable: (ticket: TicketView) => boolean;
}

/** Who a ticket is for: its requester, or a project ticket's company when it has none. */
export const contactName = (t: TicketView) =>
  t.requester
    ? (t.requester.displayName ?? t.requester.email)
    : (t.company?.name ?? 'No requester');

/** The company shown beside the contact, unless the contact already is the company. */
export const companyBeside = (t: TicketView) => (t.requester ? (t.company?.name ?? null) : null);

function Checkbox({
  ticket,
  selected,
  onToggle,
  className,
}: {
  ticket: TicketView;
  selected: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <input
      type="checkbox"
      className={cn('size-4 shrink-0', className)}
      aria-label={`Select ticket ${referenceLabel(ticket.reference)}`}
      checked={selected}
      onChange={onToggle}
    />
  );
}

/** Changes a ticket's status or priority from the list; the server checks the right again. */
function useQuickUpdate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      reference,
      change,
    }: {
      reference: string;
      change: { status?: WorkItemStatus; priority?: WorkItemPriority };
    }) =>
      api<TicketView>(`/tickets/${reference}`, { method: 'PATCH', body: JSON.stringify(change) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tickets'] }),
  });
}

function Highlight({
  on,
  children,
  className,
  onDoubleClick,
}: {
  on: boolean;
  children: React.ReactNode;
  className?: string;
  onDoubleClick?: (e: { target: EventTarget }) => void;
}) {
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (on) item.current?.scrollIntoView?.({ block: 'nearest' });
  }, [on]);
  return (
    <li
      ref={item}
      onDoubleClick={onDoubleClick}
      aria-current={on ? 'true' : undefined}
      className={cn(className, on && 'ring-2 ring-ring ring-inset')}
    >
      {children}
    </li>
  );
}

type QuickChange = { status?: WorkItemStatus; priority?: WorkItemPriority };

/**
 * Status and priority on a card. Choices are only drafted: the small Save button applies
 * them, so a stray click can't change the priority (and with it the SLA) by accident, the
 * same as on the ticket page.
 */
function QuickProperties({
  ticket: t,
  canEdit,
  update,
}: {
  ticket: TicketView;
  canEdit: boolean;
  update: ReturnType<typeof useQuickUpdate>;
}) {
  const [draft, setDraft] = useState<QuickChange>({});
  // A draft is made against what the ticket looked like then: when the ticket changes under
  // it (a colleague, a refresh), the draft is dropped so it can't come back later.
  const [base, setBase] = useState(`${t.status}/${t.priority}`);
  if (base !== `${t.status}/${t.priority}`) {
    setBase(`${t.status}/${t.priority}`);
    setDraft({});
  }
  const status = draft.status ?? t.status;
  const priority = draft.priority ?? t.priority;
  const dirty =
    canEdit && t.status !== 'cancelled' && (status !== t.status || priority !== t.priority);
  useUnsavedGuard(dirty);
  const label = referenceLabel(t.reference);
  const change = (key: keyof QuickChange, value: string) =>
    setDraft((d) => ({ ...d, [key]: value }));
  return (
    <div className="grid gap-1.5 text-sm">
      {canEdit && t.status !== 'cancelled' ? (
        <Select
          aria-label={`Status of ${label}`}
          className="h-8 w-full min-w-0"
          value={status}
          disabled={update.isPending}
          onChange={(e) => change('status', e.target.value)}
        >
          {t.status === 'reopened' && <option value="reopened">{STATUS_LABELS.reopened}</option>}
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABELS[s]}
            </option>
          ))}
        </Select>
      ) : (
        <Badge className={STATUS_STYLES[t.status]}>{STATUS_LABELS[t.status]}</Badge>
      )}
      {canEdit ? (
        <Select
          aria-label={`Priority of ${label}`}
          className="h-8 w-full min-w-0"
          value={priority}
          disabled={update.isPending}
          onChange={(e) => change('priority', e.target.value)}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABELS[p]}
            </option>
          ))}
        </Select>
      ) : (
        <PriorityText ticket={t} />
      )}
      {canEdit && <PriorityText ticket={t} noteOnly className="text-xs" />}
      {dirty && (
        <div className="flex justify-end gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8"
            aria-label={`Discard changes to ${label}`}
            title="Discard changes"
            disabled={update.isPending}
            onClick={() => setDraft({})}
          >
            <Undo2 className="size-4" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="save"
            className="size-8"
            aria-label={`Save changes to ${label}`}
            title="Save changes"
            disabled={update.isPending}
            onClick={() =>
              update.mutate(
                {
                  reference: t.reference,
                  change: {
                    ...(status !== t.status && { status }),
                    ...(priority !== t.priority && { priority }),
                  },
                },
                { onSuccess: () => setDraft({}) },
              )
            }
          >
            <Save className="size-4" />
          </Button>
        </div>
      )}
    </div>
  );
}

/** Cards: the key details, with status and priority changeable right on the card. */
export function CardList({ tickets, labels, selected, onToggle, row, editable }: LayoutProps) {
  const update = useQuickUpdate();
  return (
    <>
      <FormError error={update.error} />
      <ul className="flex flex-wrap items-start gap-2" aria-label="Tickets">
        {tickets.map((t, i) => {
          const canEdit = editable(t);
          return (
            <Highlight
              key={t.id}
              on={i === row}
              onDoubleClick={openOnDoubleClick(`/tickets/${t.reference}`)}
              className={cn(
                'grid w-60 max-w-full grid-cols-[minmax(0,1fr)] gap-2 overflow-hidden rounded-md border bg-card p-2 text-card-foreground',
                // VIP only matters on service tickets; a project card gets the project purple.
                t.kind === 'project'
                  ? 'border-violet-400/70'
                  : t.requester?.vip && 'border-amber-400/70',
              )}
            >
              <div className="flex items-start gap-2">
                <Checkbox
                  ticket={t}
                  selected={selected.includes(t.reference)}
                  onToggle={() => onToggle(t.reference)}
                  className="mt-1"
                />
                <div className="min-w-0 flex-1">
                  <a
                    href={`/tickets/${t.reference}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/tickets/${t.reference}`);
                    }}
                    className={cn(
                      'font-mono text-xs hover:text-foreground hover:underline',
                      t.unread ? UNREAD_NUMBER : 'text-muted-foreground',
                    )}
                  >
                    {referenceLabel(t.reference)}
                  </a>
                  <AttachmentFlag count={t.attachmentCount} className="ml-1.5" />
                  <PeekButton ticket={t} className="ml-1" />
                  <KindBadge kind={t.kind} className="ml-2" />
                  <span className={cn('block break-words', t.unread && 'font-bold')}>
                    {t.subject}
                    {t.unread && <UnreadNote />}
                  </span>
                  {t.progress && t.progress.total > 0 && (
                    <span className="my-1 flex items-center gap-2 text-xs text-muted-foreground">
                      <ProgressBar
                        done={t.progress.done}
                        total={t.progress.total}
                        label={`Progress of ${t.reference}`}
                        className="max-w-40"
                      />
                      {t.progress.done}/{t.progress.total}
                    </span>
                  )}
                  <span className="block text-xs break-words text-muted-foreground">
                    {t.requester?.vip && t.kind !== 'project' && (
                      <VipStar className="mr-1 size-3" />
                    )}
                    {contactName(t)}
                  </span>
                  {companyBeside(t) && (
                    <span className="block text-xs break-words text-muted-foreground">
                      {companyBeside(t)}
                    </span>
                  )}
                </div>
              </div>
              <QuickProperties ticket={t} canEdit={canEdit} update={update} />
              <div className="grid gap-0.5 text-xs text-muted-foreground">
                <span className="min-w-0 break-words">
                  {t.assignee?.displayName ?? 'Unassigned'}
                </span>
                <span className="min-w-0 break-words">
                  {t.team ? teamLabel(labels, t.team) : 'No team'}
                </span>
                <span title={t.updatedAt}>{updatedAgo(timeAgo(t.updatedAt))}</span>
              </div>
            </Highlight>
          );
        })}
      </ul>
    </>
  );
}

function cell(t: TicketView, c: TicketColumn, labels: Map<string, string>) {
  switch (c) {
    case 'contact':
      return (
        <>
          {t.requester?.vip && <VipStar className="mr-1 size-3" />}
          {contactName(t)}
        </>
      );
    case 'subject':
      return (
        <span className={cn(t.unread && 'font-bold')}>
          {t.subject}
          {t.unread && <UnreadNote />}
        </span>
      );
    case 'reference':
      return (
        <>
          <a
            href={`/tickets/${t.reference}`}
            onClick={(e) => {
              e.preventDefault();
              navigate(`/tickets/${t.reference}`);
            }}
            className={cn('font-mono text-xs hover:underline', t.unread && UNREAD_NUMBER)}
          >
            {referenceLabel(t.reference)}
          </a>
          <AttachmentFlag count={t.attachmentCount} className="ml-1" />
          <PeekButton ticket={t} className="ml-1" />
          <KindBadge kind={t.kind} className="ml-1" />
        </>
      );
    case 'status':
      return <Badge className={STATUS_STYLES[t.status]}>{STATUS_LABELS[t.status]}</Badge>;
    case 'priority':
      return <PriorityText ticket={t} />;
    case 'type':
      return t.type?.name ?? '';
    case 'channel':
      return t.channel.charAt(0).toUpperCase() + t.channel.slice(1);
    case 'team':
      return t.team ? teamLabel(labels, t.team) : 'No team';
    case 'assignee':
      return t.assignee?.displayName ?? 'Unassigned';
    case 'company':
      return t.company?.name ?? '';
    case 'site':
      return t.site?.name ?? '';
    case 'tags':
      return t.tags.join(', ');
    case 'due':
      return dateTime(t.dueAt);
    case 'scheduled':
      return dateTime(t.scheduledStart);
    case 'created':
      return dateTime(t.createdAt);
    case 'updated':
      return dateTime(t.updatedAt);
    case 'closed':
      return dateTime(t.closedAt);
    case 'timeSpent':
      return t.timeSpentMinutes > 0 ? formatMinutes(t.timeSpentMinutes) : '';
  }
}

/** Column widths the person can drag; the width being dragged shows live and is saved on release. */
export function useColumnWidths(
  widths: Record<string, number>,
  onWidths: (widths: Record<string, number>) => void,
) {
  const [live, setLive] = useState<{ key: string; width: number } | null>(null);
  const width = (key: string) => (live?.key === key ? live.width : widthOf(widths, key));
  const setWidth = (key: string, w: number) => onWidths({ ...widths, [key]: clampWidth(w, key) });
  const startResize = (key: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const start = width(key);
    let latest = start;
    const move = (m: MouseEvent) => {
      latest = clampWidth(start + m.clientX - startX, key);
      setLive({ key, width: latest });
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      setLive(null);
      if (latest !== start) onWidths({ ...widths, [key]: latest });
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };
  return { width, startResize, setWidth };
}

/** The grab handle on a heading's right edge: drag to resize, double-click to fit the contents. */
function ResizeHandle({
  name,
  onStart,
  onAuto,
}: {
  name: string;
  onStart: (key: string, e: React.MouseEvent) => void;
  onAuto?: (key: string) => void;
}) {
  return (
    <span
      aria-hidden="true"
      data-resize={name}
      onMouseDown={(e) => onStart(name, e)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={onAuto ? () => onAuto(name) : undefined}
      className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-ring/60"
    />
  );
}

/** The grid columns of a Classic or Compact row: five set widths, the subject takes the rest. */
export function listTemplate(width: (key: string) => number): string {
  const w = (k: string) => `${width(k)}px`;
  return `${w('list_reference')} minmax(0,1fr) ${w('list_status')} ${w('list_priority')} ${w('list_assignee')} ${w('list_updated')}`;
}

/** Headings for Classic and Compact, with edges to drag so people can set their own widths. */
export function ListHeader({
  template,
  startResize,
}: {
  template: string;
  startResize: (key: string, e: React.MouseEvent) => void;
}) {
  const cols = LIST_COLUMNS;
  return (
    <div
      aria-hidden="true"
      style={{ ['--cols' as string]: template }}
      className="hidden items-center border-b bg-muted text-xs font-medium text-muted-foreground md:flex"
    >
      <span className="w-10 shrink-0" />
      <div className="grid min-w-0 flex-1 gap-2 pr-2 md:[grid-template-columns:var(--cols)]">
        <span className="relative py-2">
          {cols[0].label}
          <ResizeHandle name={cols[0].key} onStart={startResize} />
        </span>
        <span className="py-2">Subject</span>
        {cols.slice(1).map((c) => (
          <span key={c.key} className="relative py-2">
            {c.label}
            <ResizeHandle name={c.key} onStart={startResize} />
          </span>
        ))}
      </div>
    </div>
  );
}

/** The table: right-click a heading to choose columns, drag headings to reorder, drag an edge to resize. */
export function TicketTable({
  tickets,
  labels,
  selected,
  onToggle,
  row,
  prefs,
  onSort,
  onColumns,
  onWidths,
  allChosen,
  onToggleAll,
}: LayoutProps & {
  prefs: TicketListPrefs;
  onSort: (column: string) => void;
  onColumns: (columns: TicketColumn[]) => void;
  onWidths: (widths: Record<string, number>) => void;
  allChosen: boolean;
  onToggleAll: () => void;
}) {
  // On the inner div, not the cell: browsers ignore max-width on table cells, and the table is
  // min-w-max, so without a width cap on the content long text would never clip or wrap.
  const clip = prefs.wrap ? 'whitespace-normal break-words' : 'truncate';
  const menuBox = useRef<HTMLDivElement>(null);
  const { width, startResize, setWidth } = useColumnWidths(prefs.widths, onWidths);
  const tableBox = useRef<HTMLDivElement>(null);
  /** Double-click on a heading's edge: fit the column to its widest content. */
  const autoSize = (key: string) => {
    const cells = tableBox.current?.querySelectorAll<HTMLElement>(`[data-col="${key}"]`) ?? [];
    let widest = 0;
    cells.forEach((cell) => {
      const inner = (cell.firstElementChild as HTMLElement | null) ?? cell;
      const { width: w, whiteSpace: ws, display: d } = inner.style;
      inner.style.width = 'max-content';
      inner.style.whiteSpace = 'nowrap';
      inner.style.display = 'block';
      widest = Math.max(widest, inner.offsetWidth);
      inner.style.width = w;
      inner.style.whiteSpace = ws;
      inner.style.display = d;
    });
    // Plus the cell's side padding and a little room for the sort arrow.
    setWidth(key, widest + 24 + 4);
  };
  const total = 40 + prefs.columns.reduce((n, k) => n + width(k), 0);
  // Right-click a heading to choose columns; drag the optional headings to reorder them.
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState<TicketColumn | null>(null);
  // Where the dragged column would land: before or after this column.
  const [dropAt, setDropAt] = useState<{ column: TicketColumn; side: 'before' | 'after' } | null>(
    null,
  );
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    // Scrolling the page closes the menu, but scrolling inside it must not.
    const onScroll = (e: Event) => {
      if (!menuBox.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu]);
  const drop = () => {
    if (dragging && dropAt && dragging !== dropAt.column) {
      const next = prefs.columns.filter((c) => c !== dragging);
      next.splice(next.indexOf(dropAt.column) + (dropAt.side === 'after' ? 1 : 0), 0, dragging);
      onColumns(next);
    }
    setDragging(null);
    setDropAt(null);
  };
  // The line drawn on the edge of a column where a dragged one would land.
  const edge = (c: TicketColumn) =>
    dropAt?.column === c && dragging && dragging !== c
      ? dropAt.side === 'before'
        ? 'shadow-[inset_3px_0_0_0_var(--primary)]'
        : 'shadow-[inset_-3px_0_0_0_var(--primary)]'
      : '';
  const head = (key: TicketColumn, label: string) => {
    const sort = SORTABLE[key];
    const active = sort && prefs.sortColumn === sort;
    return (
      <th
        key={key}
        data-col={key}
        scope="col"
        draggable
        onDragStart={() => setDragging(key)}
        onDragOver={(e) => {
          if (!dragging) return;
          e.preventDefault();
          const box = e.currentTarget.getBoundingClientRect();
          const side = e.clientX < box.left + box.width / 2 ? 'before' : 'after';
          if (dropAt?.column !== key || dropAt.side !== side) setDropAt({ column: key, side });
        }}
        onDrop={drop}
        onDragEnd={() => {
          setDragging(null);
          setDropAt(null);
        }}
        title="Drag to move. Right-click to choose columns."
        style={{ width: width(key) }}
        aria-sort={active ? (prefs.sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
        className={cn(
          'relative overflow-hidden bg-muted px-2 py-2 text-left font-medium whitespace-nowrap',
          'cursor-grab border-r border-foreground/30',
          dragging === key && 'opacity-50',
          edge(key),
        )}
      >
        <span className="inline-block">
          {sort ? (
            <button
              type="button"
              onClick={() => onSort(key)}
              className="inline-flex items-center gap-1 hover:text-foreground"
            >
              {label}
              {active &&
                (prefs.sortDir === 'asc' ? (
                  <ArrowUp className="size-3.5" />
                ) : (
                  <ArrowDown className="size-3.5" />
                ))}
            </button>
          ) : (
            label
          )}
        </span>
        <ResizeHandle name={key} onStart={startResize} onAuto={autoSize} />
      </th>
    );
  };
  return (
    <div ref={tableBox} className="overflow-x-auto rounded-md border">
      <table
        className="border-collapse text-sm"
        style={{ tableLayout: 'fixed', width: '100%', minWidth: total }}
        aria-label="Tickets"
      >
        <colgroup>
          <col style={{ width: 40 }} />
          {prefs.columns.map((k) => (
            <col key={k} style={{ width: width(k) }} />
          ))}
          {/* Takes up the room left over, so the row lines run the full width. */}
          <col />
        </colgroup>
        <thead>
          <tr
            className="border-b"
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY });
            }}
          >
            <th className="sticky left-0 z-10 w-10 bg-muted px-2 py-2">
              <input
                type="checkbox"
                className="size-4"
                aria-label="Select all shown"
                checked={allChosen}
                onChange={onToggleAll}
              />
            </th>
            {prefs.columns.map((c) => head(c, COLUMN_LABELS[c]))}
            <th role="presentation" className="bg-muted p-0" />
          </tr>
        </thead>
        <tbody className="divide-y">
          {tickets.map((t, i) => {
            return (
              <tr
                key={t.id}
                aria-current={i === row ? 'true' : undefined}
                onDoubleClick={openOnDoubleClick(`/tickets/${t.reference}`)}
                // Opaque colours only: the sticky cells inherit the row's background, and a
                // see-through one would let the scrolled columns show through them.
                className={cn('bg-background hover:bg-muted', i === row && 'bg-accent')}
              >
                <td className="sticky left-0 z-10 bg-inherit px-2 py-2">
                  <Checkbox
                    ticket={t}
                    selected={selected.includes(t.reference)}
                    onToggle={() => onToggle(t.reference)}
                  />
                </td>
                {prefs.columns.map((c) => (
                  <td
                    key={c}
                    data-col={c}
                    className={cn('overflow-hidden px-2 py-2 align-top', edge(c))}
                  >
                    <div className={clip}>{cell(t, c, labels)}</div>
                  </td>
                ))}
                <td role="presentation" className="p-0" />
              </tr>
            );
          })}
        </tbody>
      </table>
      {menu && (
        <div
          ref={menuBox}
          role="menu"
          aria-label="Columns"
          style={{
            left: Math.max(0, Math.min(menu.x, window.innerWidth - 240)),
            top: Math.max(0, Math.min(menu.y, window.innerHeight - 420)),
          }}
          className="fixed z-50 grid max-h-[26rem] w-56 overflow-y-auto rounded-md border bg-card p-1 text-sm shadow-md"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <p className="px-2 py-1 text-xs text-muted-foreground">
            Columns ({prefs.columns.length} of {MAX_COLUMNS}). Contact and Subject can be moved but
            not switched off.
          </p>
          {COLUMNS.map((c) => {
            const on = prefs.columns.includes(c);
            return (
              <button
                key={c}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                disabled={
                  (!on && prefs.columns.length >= MAX_COLUMNS) || REQUIRED_COLUMNS.includes(c)
                }
                onClick={() => onColumns(toggleColumn(prefs.columns, c))}
                className="flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50"
              >
                <span className="flex size-4 items-center justify-center rounded border">
                  {on && <span className="size-2 rounded-sm bg-primary" />}
                </span>
                {COLUMN_LABELS[c]}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Inbox: the list on the left, the chosen ticket's conversation on the right. */
export function InboxLayout({
  tickets,
  labels,
  selected,
  onToggle,
  row,
  editable,
  onPick,
}: LayoutProps & { onPick: (index: number) => void }) {
  const current = tickets[Math.min(Math.max(row, 0), tickets.length - 1)];
  // The ticket the person chose by click or key, by ID: rows move as tickets arrive and leave.
  const [picked, setPicked] = useState<string>();
  const [seenRow, setSeenRow] = useState(row);
  if (row !== seenRow) {
    setSeenRow(row);
    setPicked(row >= 0 ? current?.id : undefined);
  }
  // The full ticket through its own address, as on the ticket page, so that opening it here is
  // recorded as a view (ticket.viewed) before its conversation is shown.
  const full = useQuery({
    queryKey: ['tickets', current?.reference],
    queryFn: () => api<TicketView>(`/tickets/${encodeURIComponent(current!.reference)}`),
    enabled: !!current,
  });
  const shownItem = useRef<HTMLLIElement>(null);
  useEffect(() => {
    shownItem.current?.scrollIntoView?.({ block: 'nearest' });
  }, [current?.id]);
  return (
    <div className="grid gap-2.5 lg:grid-cols-[22rem_minmax(0,1fr)]">
      <ul className="max-h-[70vh] divide-y overflow-y-auto rounded-md border" aria-label="Tickets">
        {tickets.map((t, i) => (
          <li
            key={t.id}
            ref={t === current ? shownItem : undefined}
            aria-current={t === current ? 'true' : undefined}
            onDoubleClick={openOnDoubleClick(`/tickets/${t.reference}`)}
            className={cn('flex items-start hover:bg-accent/50', t === current && 'bg-accent/60')}
          >
            <Checkbox
              ticket={t}
              selected={selected.includes(t.reference)}
              onToggle={() => onToggle(t.reference)}
              className="mx-3 mt-3.5"
            />
            <button
              type="button"
              onClick={() => {
                setPicked(t.id);
                onPick(i);
              }}
              className="grid min-w-0 flex-1 gap-0.5 py-2.5 pr-2 text-left text-sm"
            >
              <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  {t.requester?.vip && <VipStar className="mr-1 size-3" />}
                  {contactName(t)}
                </span>
                <span title={t.updatedAt}>{updatedAgo(timeAgo(t.updatedAt))}</span>
              </span>
              <span className={cn('truncate', t.unread && 'font-bold')}>
                {t.subject}
                {t.unread && <UnreadNote />}
              </span>
              <span className="flex items-center gap-2 text-xs">
                <Badge className={STATUS_STYLES[t.status]}>{STATUS_LABELS[t.status]}</Badge>
                <PriorityText ticket={t} />
                <span className="min-w-0 truncate text-muted-foreground">
                  {t.assignee?.displayName ?? 'Unassigned'}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {current && (
        <section
          aria-label="Selected ticket"
          className="grid min-w-0 content-start gap-2 rounded-md border p-2"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <a
                href={`/tickets/${current.reference}`}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(`/tickets/${current.reference}`);
                }}
                className="font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {referenceLabel(current.reference)}
              </a>
              <AttachmentFlag count={current.attachmentCount} className="ml-1.5" />
              <KindBadge kind={current.kind} className="ml-2" />
              <h2 className="text-lg font-semibold">{current.subject}</h2>
              <p className="text-sm text-muted-foreground">
                {contactName(current)}
                {companyBeside(current) && ` · ${companyBeside(current)}`}
                {current.team ? ` · ${teamLabel(labels, current.team)}` : ' · No team'}
              </p>
            </div>
            <a
              href={`/tickets/${current.reference}`}
              onClick={(e) => {
                e.preventDefault();
                navigate(`/tickets/${current.reference}`);
              }}
              className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
            >
              Open full ticket <ExternalLink className="size-3.5" />
            </a>
          </div>
          <FormError error={full.error} />
          {full.data?.id === current.id && (
            <Conversation
              key={current.id}
              ticket={full.data}
              readOnly={!editable(full.data)}
              // A ticket that shows by itself, or slides into the chosen row, stays unread.
              markRead={picked === current.id}
            />
          )}
        </section>
      )}
    </div>
  );
}
