import type { AccessSummary, Permission, TicketKind } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** What the signed-in person may do. The API checks every action again; this only hides. */
export function useAccess() {
  return useQuery({ queryKey: ['access'], queryFn: () => api<AccessSummary>('/access/me') });
}

/** Whether a permission is held on a node; without a node, for the whole organisation. */
export function can(
  access: AccessSummary | undefined,
  permission: Permission,
  nodeId?: string | null,
) {
  if (!access) return false;
  if (access.globalAdmin) return true;
  if (permission === 'organisation.configure') return false;
  // C-level manages the whole organisation, short of its settings.
  if (nodeId === undefined || nodeId === null) return access.cLevel === true;
  return access.nodes[nodeId]?.includes(permission) ?? false;
}

/** Whether a permission is held anywhere (or the person is a super admin). */
export function canAnywhere(access: AccessSummary | undefined, permission: Permission) {
  if (!access) return false;
  // Managing customers comes from the groups ticked in Visibility, not from a place on the tree.
  if (permission === 'customers.manage') return access.globalAdmin || !!access.manageCustomers;
  return access.globalAdmin || Object.values(access.nodes).some((p) => p.includes(permission));
}

/** Whether the admin screens have anything for this person. */
export function seesAdmin(access: AccessSummary | undefined) {
  return (
    canAnywhere(access, 'people.manage') ||
    canAnywhere(access, 'tree.manage') ||
    canAnywhere(access, 'responses.manage')
  );
}

/** Whether the Visibility table lets the person open or change this kind of ticket. */
export function allowsKind(
  access: AccessSummary | undefined,
  action: 'open' | 'edit',
  kind: TicketKind,
) {
  return !access?.kinds || access.kinds[action].includes(kind);
}

/** Whether team-to-team access lets the person change this team's tickets, of either kind. */
export function changesTeam(access: AccessSummary | undefined, teamId: string | undefined) {
  return !!teamId && !!access?.teamAccess?.edit.includes(teamId);
}
