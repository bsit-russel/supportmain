import type {
  TicketColumn,
  TicketColumnSort,
  TicketLayout,
  TicketListPrefs,
  TicketView,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export const LAYOUT_LABELS: Record<TicketLayout, string> = {
  card: 'Card',
  classic: 'Classic',
  compact: 'Compact',
  table: 'Table',
  inbox: 'Inbox',
};
export const LAYOUTS = Object.keys(LAYOUT_LABELS) as TicketLayout[];

/** The layouts that can put VIP contacts' tickets first. */
export const VIP_FIRST_LAYOUTS: TicketLayout[] = ['card', 'table', 'inbox'];

export const COLUMN_LABELS: Record<TicketColumn, string> = {
  reference: 'Ticket',
  contact: 'Contact',
  subject: 'Subject',
  status: 'Status',
  priority: 'Priority',
  type: 'Type',
  channel: 'Channel',
  team: 'Team',
  assignee: 'Assigned to',
  company: 'Company',
  site: 'Site',
  tags: 'Tags',
  due: 'Due',
  scheduled: 'Booked',
  created: 'Created',
  updated: 'Updated',
  closed: 'Closed',
  timeSpent: 'Time spent',
};
export const COLUMNS = Object.keys(COLUMN_LABELS) as TicketColumn[];

/** The table shows at most 15 columns. Ticket, Contact and Subject can move but can't be hidden. */
export const MAX_COLUMNS = 15;
export const REQUIRED_COLUMNS: TicketColumn[] = ['reference', 'contact', 'subject'];

/** The columns that can be sorted (tags can't). */
export const SORTABLE: Record<string, TicketColumnSort> = {
  contact: 'requester',
  subject: 'subject',
  reference: 'reference',
  status: 'status',
  priority: 'priority',
  type: 'type',
  channel: 'channel',
  team: 'team',
  assignee: 'assignee',
  company: 'company',
  site: 'site',
  due: 'due',
  scheduled: 'scheduled',
  created: 'created',
  updated: 'updated',
  closed: 'closed',
};

export const DEFAULT_PREFS: TicketListPrefs = {
  layout: 'card',
  vipFirst: false,
  columns: [
    'reference',
    'contact',
    'subject',
    'status',
    'priority',
    'team',
    'assignee',
    'created',
    'updated',
  ],
  wrap: false,
  widths: {},
  sortColumn: null,
  sortDir: 'asc',
};

const KEY = ['ticket-list-prefs'];

/** The person's saved list look, kept on their profile so it follows them to any computer. */
export function useListPrefs() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: KEY,
    queryFn: () => api<TicketListPrefs>('/ticket-list-preferences'),
    staleTime: 5 * 60_000,
  });
  const save = useMutation({
    mutationFn: (prefs: TicketListPrefs) =>
      api<TicketListPrefs>('/ticket-list-preferences', {
        method: 'PUT',
        body: JSON.stringify(prefs),
      }),
    // Show the change at once; put the old look back if saving fails.
    onMutate: async (prefs) => {
      await queryClient.cancelQueries({ queryKey: KEY });
      const before = queryClient.getQueryData<TicketListPrefs>(KEY);
      queryClient.setQueryData(KEY, prefs);
      return { before };
    },
    onError: (_e, _p, ctx) => {
      if (ctx?.before) queryClient.setQueryData(KEY, ctx.before);
    },
  });
  const prefs = query.data ?? DEFAULT_PREFS;
  return {
    prefs,
    loaded: query.data !== undefined || query.isError,
    error: save.error,
    change: (patch: Partial<TicketListPrefs>) => save.mutate({ ...prefs, ...patch }),
  };
}

/** Moves a column one place along the chosen columns. */
export function moveColumn(columns: TicketColumn[], column: TicketColumn, by: -1 | 1) {
  const i = columns.indexOf(column);
  const j = i + by;
  if (i < 0 || j < 0 || j >= columns.length) return columns;
  const next = [...columns];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/** Adds or removes a column (never Contact or Subject), at most MAX_COLUMNS; new ones go last. */
export function toggleColumn(columns: TicketColumn[], column: TicketColumn): TicketColumn[] {
  if (columns.includes(column)) {
    return REQUIRED_COLUMNS.includes(column) ? columns : columns.filter((c) => c !== column);
  }
  if (columns.length >= MAX_COLUMNS) return columns;
  return [...columns, column];
}

/** A date and time for a table cell, in South African style. */
export function dateTime(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Whether the ticket is the signed-in person's to change (the same rule as the ticket page). */
export function canChange(
  ticket: TicketView,
  can: (team: string) => boolean,
  isAssigner: boolean,
  userId: string | undefined,
): boolean {
  if (ticket.mergedInto) return false;
  return ticket.team ? can(ticket.team.id) : ticket.assignee?.id === userId || isAssigner;
}

/** Column widths in pixels until the person sets their own. */
export const DEFAULT_WIDTHS: Record<string, number> = {
  contact: 192,
  subject: 256,
  // Classic and Compact: the subject takes whatever room is left.
  list_reference: 152,
  list_status: 144,
  list_priority: 190,
  list_assignee: 176,
  list_updated: 160,
};

/** The columns Classic and Compact let the person resize, with their headings. */
export const LIST_COLUMNS = [
  { key: 'list_reference', label: 'Ticket' },
  { key: 'list_status', label: 'Status' },
  { key: 'list_priority', label: 'Priority' },
  { key: 'list_assignee', label: 'Assigned to' },
  { key: 'list_updated', label: 'Updated' },
] as const;

/**
 * Columns that hold a longer unbreakable word get a higher floor, so the text wraps between words
 * instead of being clipped (the Priority note reads "(breached 1h 52m ago)").
 */
const COLUMN_FLOORS: Record<string, number> = { priority: 110, list_priority: 110 };
export const minWidthOf = (key?: string): number =>
  Math.max(MIN_COLUMN_WIDTH, (key && COLUMN_FLOORS[key]) || 0);

export const clampWidth = (w: number, key?: string) =>
  Math.min(MAX_COLUMN_WIDTH, Math.max(minWidthOf(key), Math.round(w)));
export const DEFAULT_COLUMN_WIDTH = 150;
export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 800;

export function widthOf(widths: Record<string, number>, key: string): number {
  return Math.max(minWidthOf(key), widths[key] ?? DEFAULT_WIDTHS[key] ?? DEFAULT_COLUMN_WIDTH);
}

/** "Updated 5 minutes ago", the same wording in every view. */
export function updatedAgo(ago: string): string {
  return `Updated ${ago}`;
}
