import type {
  PoolCount,
  TicketSort,
  TicketTypeView,
  TreeNodeView,
  WorkItemPriority,
  WorkItemStatus,
} from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useAccess } from '@/lib/access';
import { api } from '@/lib/api';

export const STATUS_LABELS: Record<WorkItemStatus, string> = {
  new: 'New',
  open: 'In progress',
  reopened: 'Reopened',
  pending: 'Awaiting reply',
  on_hold: 'On hold',
  resolved: 'Resolved and closed',
  closed_no_response: 'Closed - No Response',
  merged: 'Merged',
  cancelled: 'Cancelled',
};

/** The statuses a ticket can be set to; Cancelled has its own action, Reopened and Merged are set by the system. */
export const STATUSES = (Object.keys(STATUS_LABELS) as WorkItemStatus[]).filter(
  (s) => s !== 'cancelled' && s !== 'merged' && s !== 'reopened',
);
export const OPEN_STATUSES: WorkItemStatus[] = ['new', 'open', 'reopened', 'pending', 'on_hold'];
export const CLOSED_STATUSES: WorkItemStatus[] = ['resolved', 'closed_no_response', 'merged'];

/** Badge colours for each status, readable in light and dark mode. */
export const STATUS_STYLES: Record<WorkItemStatus, string> = {
  new: 'border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-100',
  open: 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100',
  reopened:
    'border-orange-300 bg-orange-50 text-orange-900 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-100',
  pending:
    'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100',
  on_hold:
    'border-violet-300 bg-violet-50 text-violet-900 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-100',
  resolved: 'text-muted-foreground',
  closed_no_response: 'text-muted-foreground',
  merged: 'text-muted-foreground',
  cancelled: 'text-muted-foreground line-through',
};

export const PRIORITY_LABELS: Record<WorkItemPriority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent',
};

export const PRIORITIES = Object.keys(PRIORITY_LABELS) as WorkItemPriority[];

export const PRIORITY_STYLES: Record<WorkItemPriority, string> = {
  low: 'text-muted-foreground',
  medium: '',
  high: 'font-medium text-orange-700 dark:text-orange-300',
  urgent: 'font-semibold text-red-700 dark:text-red-300',
};

export const SORT_LABELS: Record<TicketSort, string> = {
  newest: 'Newest first',
  oldest: 'Oldest first',
  updated: 'Recently updated',
  priority: 'Priority',
  due: 'Due soonest',
  scheduled: 'Booked soonest',
};

export function useTicketTypes() {
  return useQuery({
    queryKey: ['ticket-types'],
    queryFn: () => api<TicketTypeView[]>('/ticket-types'),
    staleTime: 5 * 60_000,
  });
}

function useTree() {
  return useQuery({ queryKey: ['tree'], queryFn: () => api<TreeNodeView[]>('/tree') });
}

/**
 * Each node's name with its parent's, such as "Support › Tier 2", so teams with the same
 * name in different groups can be told apart. Top-level nodes keep just their name.
 */
export function teamLabels(nodes: TreeNodeView[]): Map<string, string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return new Map(
    nodes.map((n) => {
      const parent = n.parentId ? byId.get(n.parentId) : undefined;
      return [n.id, parent ? `${parent.name} › ${n.name}` : n.name];
    }),
  );
}

/** Labels for every team in the tree (see teamLabels). */
export function useTeamLabels(): Map<string, string> {
  const tree = useTree();
  return teamLabels(tree.data ?? []);
}

/** A team's label, falling back to its plain name while the tree loads. */
export function teamLabel(labels: Map<string, string>, team: { id: string; name: string }) {
  return labels.get(team.id) ?? team.name;
}

/** The teams the signed-in person works, where they can create tickets, with their labels. */
export function useMyTeams(): { id: string; label: string }[] {
  const access = useAccess();
  const tree = useTree();
  const nodes = tree.data ?? [];
  const labels = teamLabels(nodes);
  const a = access.data;
  if (!a) return [];
  return nodes
    .filter((n) => a.globalAdmin || a.nodes[n.id]?.includes('tickets.work'))
    .map((n) => ({ id: n.id, label: labels.get(n.id)! }))
    .sort((x, y) => x.label.localeCompare(y.label));
}

/** How many open tickets wait in the Unassigned pool (for people who assign tickets). */
export function usePoolCount(enabled: boolean) {
  return useQuery({
    queryKey: ['pool-count'],
    queryFn: () => api<PoolCount>('/tickets/pool-count'),
    enabled,
  });
}
