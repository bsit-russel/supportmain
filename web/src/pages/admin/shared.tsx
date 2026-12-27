import type { NodeRole, PersonView, TreeNodeView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export const ROLE_LABELS: Record<NodeRole, string> = {
  executive: 'Executive',
  lead: 'Manager',
  team_lead: 'Team lead',
  coordinator: 'Coordinator',
};

export const STATUS_LABELS = {
  invited: 'Invited',
  active: 'Active',
  disabled: 'Disabled',
  locked: 'Locked',
  deleted: 'Deleted',
} as const;

/**
 * Everyone in the organisation. `screen` says which screen is asking, because each look is
 * recorded in the audit log under that screen's name (and each screen keeps its own copy).
 */
export function usePeople(screen: 'people' | 'teams', enabled = true) {
  return useQuery({
    queryKey: ['admin', 'people', screen],
    queryFn: () => api<PersonView[]>(`/admin/people${screen === 'teams' ? '?screen=teams' : ''}`),
    enabled,
  });
}

export function useTree() {
  return useQuery({ queryKey: ['tree'], queryFn: () => api<TreeNodeView[]>('/tree') });
}

/** A change through the admin API; afterwards everything the admin screens show is reloaded. */
export function useAdminChange<T = void>(call: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: call,
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin'] }),
        queryClient.invalidateQueries({ queryKey: ['tree'] }),
        queryClient.invalidateQueries({ queryKey: ['access'] }),
      ]);
    },
  });
}

export const send = (method: string, path: string, body?: unknown) =>
  api<unknown>(`/admin${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

export { Badge } from '@/components/ui/badge';
export { Select } from '@/components/ui/select';

/** Each node's path from the top, for example "Support › Service Desk". */
export function nodePaths(nodes: TreeNodeView[]): Map<string, string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const paths = new Map<string, string>();
  for (const node of nodes) {
    const names: string[] = [];
    const seen = new Set<string>();
    for (
      let n: TreeNodeView | undefined = node;
      n && !seen.has(n.id);
      n = n.parentId ? byId.get(n.parentId) : undefined
    ) {
      seen.add(n.id);
      names.unshift(n.name);
    }
    paths.set(node.id, names.join(' › '));
  }
  return paths;
}

/** The tree in display order: each node followed by its children, with its depth. */
export function flattenTree(nodes: TreeNodeView[]): { node: TreeNodeView; depth: number }[] {
  const children = new Map<string | null, TreeNodeView[]>();
  const ids = new Set(nodes.map((n) => n.id));
  for (const node of nodes) {
    const parent = node.parentId && ids.has(node.parentId) ? node.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  const out: { node: TreeNodeView; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const node of (children.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      out.push({ node, depth });
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
