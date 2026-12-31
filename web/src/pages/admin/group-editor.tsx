import type {
  AccessSummary,
  GroupAccessRequest,
  NodeKind,
  PersonView,
  TreeNodeView,
  TreeSettings,
  VisibilitySettings,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { PersonPicker } from '@/components/person-picker';
import { PlusLabel } from '@/components/plus-label';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { can } from '@/lib/access';
import { api } from '@/lib/api';
import { accessChanges, GroupAccess } from './group-access';
import { MoveSection } from './people';
import { flattenTree, ROLE_LABELS, Select, send, useAdminChange, useTree } from './shared';
import { childKinds, KIND_LABELS, ROLES, ROLES_BY_KIND, type TreeData } from './tree-data';

const MOVE_WAIT_SECONDS = 5;

/**
 * Moves a node, with everything in it, under another one. Super admins only, behind a
 * confirmation that can't be pressed for a few seconds.
 */
export function MoveNodeForm({ node }: { node: TreeNodeView }) {
  const tree = useTree();
  const nodes = tree.data ?? [];
  const [target, setTarget] = useState('');
  const [wait, setWait] = useState<number | null>(null);
  const move = useAdminChange(() =>
    send('PATCH', `/tree/${node.id}/parent`, { parentId: target === TOP ? null : target }),
  );
  useEffect(() => {
    if (wait === null || wait === 0) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  // Not the node itself or anything below it, and not where it already is.
  const inside = new Set([node.id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const n of nodes) {
      if (n.parentId && inside.has(n.parentId) && !inside.has(n.id)) {
        inside.add(n.id);
        grew = true;
      }
    }
  }
  // Only where the fixed order allows it: a department under a division, a team under a department.
  const options = flattenTree(nodes).filter(
    ({ node: n }) =>
      !inside.has(n.id) && n.id !== node.parentId && childKinds(n.kind).includes(node.kind),
  );
  const targetName =
    target === TOP ? 'the top' : (nodes.find((n) => n.id === target)?.name ?? 'there');
  const id = `move-node-${node.id}`;

  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>Move {node.name}</Label>
      {wait !== null ? (
        <div className="grid gap-2 rounded-md border p-2">
          <p className="text-sm">
            Move {node.name} and everything in it to {targetName}? Who manages it, and who can see
            and work its tickets, changes with it.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={wait > 0 || move.isPending}
              onClick={() =>
                move.mutate(undefined, {
                  onSuccess: () => {
                    setWait(null);
                    setTarget('');
                  },
                })
              }
            >
              {wait > 0 ? `Move it (${wait})` : 'Move it'}
            </Button>
            <Button variant="outline" onClick={() => setWait(null)}>
              Keep it where it is
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <Select
            id={id}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className="min-w-0 flex-1"
          >
            <option value="">Choose where…</option>
            {node.kind === 'division' && node.parentId && <option value={TOP}>To the top</option>}
            {options.map(({ node: n, depth }) => (
              <option key={n.id} value={n.id}>
                {`${'\u00a0\u00a0'.repeat(depth)}Under ${n.name} (${KIND_LABELS[n.kind].toLowerCase()})`}
              </option>
            ))}
          </Select>
          <Button variant="outline" disabled={!target} onClick={() => setWait(MOVE_WAIT_SECONDS)}>
            Move…
          </Button>
        </div>
      )}
      <FormError error={move.error} />
    </div>
  );
}

const TOP = 'top';

export function AddNodeForm({
  parent,
  onAdded,
}: {
  parent: TreeNodeView | null;
  onAdded: (id: string) => void;
}) {
  const [name, setName] = useState('');
  // The order is fixed: C-level, then divisions, departments, teams.
  const kind: NodeKind | undefined = childKinds(parent?.kind ?? null)[0];
  const add = useAdminChange(() =>
    send('POST', '/tree', { parentId: parent?.id ?? null, kind: kind!, name }),
  );
  const id = `add-node-${parent?.id ?? 'top'}`;
  if (!kind) return null;

  function submit(event: FormEvent) {
    event.preventDefault();
    add.mutate(undefined, {
      onSuccess: (node) => {
        setName('');
        onAdded((node as TreeNodeView).id);
      },
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-2" noValidate>
      <Label htmlFor={id}>
        {parent
          ? `Add a ${KIND_LABELS[kind].toLowerCase()} below ${parent.name}`
          : `Add a ${KIND_LABELS[kind].toLowerCase()}`}
      </Label>
      <div className="flex gap-2">
        <Input id={id} placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" variant="outline" disabled={add.isPending || !name.trim()}>
          <PlusLabel />
        </Button>
      </div>
      <FormError error={add.error} />
    </form>
  );
}

/** One list of people in a group's editor: who holds it now, and what the draft changes. */
interface ListSpec {
  key: string;
  title: string;
  holders: PersonView[];
  editable: boolean;
  /** The most people this list holds, if limited. */
  limit?: number;
  add: (userId: string) => Promise<unknown>;
  remove: (userId: string) => Promise<unknown>;
}

/** What a group's pencil window can change; null node means the C-level group. */
function listsFor(node: TreeNodeView | null, data: TreeData, access: AccessSummary): ListSpec[] {
  if (!node) {
    return [
      {
        key: 'c-level',
        title: 'C-level',
        holders: data.cLevel,
        editable: can(access, 'tree.manage', null),
        add: (id) => send('POST', `/people/${id}/c-level`, { cLevel: true }),
        remove: (id) => send('POST', `/people/${id}/c-level`, { cLevel: false }),
      },
    ];
  }
  const fromAbove = can(access, 'tree.manage', node.parentId);
  const roleLists: ListSpec[] = ROLES.filter(
    (role) => data.holders(node.id, role).length > 0 || ROLES_BY_KIND[node.kind].includes(role),
  ).map((role) => ({
    key: role,
    title: `${ROLE_LABELS[role]}s`,
    holders: data.holders(node.id, role),
    // Only C-level and super admins give the executive role (the server checks it too).
    editable: fromAbove && (role !== 'executive' || access.cLevel || access.globalAdmin),
    limit: role === 'team_lead' ? 1 : undefined,
    add: (id) => send('POST', `/tree/${node.id}/roles`, { userId: id, role }),
    remove: (id) => send('DELETE', `/tree/${node.id}/roles/${role}/${id}`),
  }));
  return [
    ...roleLists,
    {
      key: 'members',
      title: 'Members',
      holders: data.members(node.id),
      editable: can(access, 'people.manage', node.id),
      add: (id) => send('POST', `/tree/${node.id}/members`, { userId: id }),
      remove: (id) => send('DELETE', `/tree/${node.id}/members/${id}`),
    },
  ];
}

/** Whether the pencil button has anything to offer this person for this box. */
export function canEditGroup(node: TreeNodeView | null, access: AccessSummary): boolean {
  if (!node) return can(access, 'tree.manage', null);
  return (
    can(access, 'tree.manage', node.parentId) ||
    can(access, 'tree.manage', node.id) ||
    can(access, 'people.manage', node.id)
  );
}

/**
 * The window a box's spanner button opens: only that group, its name,
 * the people in each of its places, and the bigger actions (add below, move, remove). People
 * and name changes are drafted and applied by Save; Cancel throws them away. Moving a person
 * or a group, adding below and removing apply at once, behind their own confirmation.
 */
export function GroupEditor({
  node,
  data,
  access,
  onClose,
}: {
  node: TreeNodeView | null;
  data: TreeData;
  access: AccessSummary;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const lists = listsFor(node, data, access);
  const [name, setName] = useState(node?.name ?? '');
  const [adds, setAdds] = useState<Record<string, PersonView[]>>({});
  const [removes, setRemoves] = useState<Record<string, string[]>>({});
  // Job titles typed in this window, by person; applied by Save with the rest.
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [movingId, setMovingId] = useState<string | null>(null);
  const canRename = node !== null && can(access, 'tree.manage', node.parentId);
  const renamed = canRename && name.trim() !== '' && name.trim() !== node.name;
  const settings = useQuery({
    queryKey: ['tree-settings'],
    queryFn: () => api<TreeSettings>('/tree-settings'),
  });
  const coordinatorTeamSize = settings.data?.coordinatorTeamSize ?? 10;
  // Which tickets this group works, and which other groups' it may too: a super admin's
  // settings, drafted here and applied by Save like the rest.
  const visibility = useQuery({
    queryKey: ['admin-visibility'],
    queryFn: () => api<VisibilitySettings>('/admin/visibility'),
    enabled: node !== null && access.globalAdmin,
  });
  const [accessDraft, setAccessDraft] = useState<GroupAccessRequest>({});
  const accessChange = node ? accessChanges(visibility.data, node.id, accessDraft) : null;

  const titleChanges = data.people.filter(
    (p) =>
      p.canTitle &&
      !Object.values(removes).some((ids) => ids.includes(p.id)) &&
      titles[p.id] !== undefined &&
      titles[p.id]!.trim() !== (p.jobTitle ?? ''),
  );
  const added = new Set(Object.values(adds).flatMap((l) => l.map((p) => p.id)));
  const changeCount =
    Object.values(adds).reduce((n, l) => n + l.length, 0) +
    Object.values(removes).reduce((n, l) => n + l.length, 0) +
    (renamed ? 1 : 0) +
    titleChanges.length +
    (accessChange ? 1 : 0);

  const save = useMutation({
    mutationFn: async () => {
      // Renames and removals first, so a freed team lead place can be taken in the same Save.
      if (renamed && node) await send('PATCH', `/tree/${node.id}`, { name: name.trim() });
      for (const l of lists) for (const id of removes[l.key] ?? []) await l.remove(id);
      for (const l of lists) for (const p of adds[l.key] ?? []) await l.add(p.id);
      for (const p of titleChanges) {
        await send('PUT', `/people/${p.id}/job-title`, {
          jobTitle: titles[p.id]!.trim() || null,
        });
      }
      if (accessChange && node) {
        const data = await api<VisibilitySettings>(`/admin/visibility/groups/${node.id}`, {
          method: 'PUT',
          body: JSON.stringify(accessChange),
        });
        queryClient.setQueryData(['admin-visibility'], data);
        void queryClient.invalidateQueries({ queryKey: ['tickets'] });
      }
    },
    onSettled: async (_data, error) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin'] }),
        queryClient.invalidateQueries({ queryKey: ['tree'] }),
        queryClient.invalidateQueries({ queryKey: ['access'] }),
      ]);
      // What was applied is now on the server; the window shows that, not the old draft.
      if (error) {
        setAdds({});
        setRemoves({});
        setTitles({});
      }
    },
    onSuccess: onClose,
  });

  const remove = useAdminChange(() => send('DELETE', `/tree/${node!.id}`));
  const canAddBelow = node !== null && can(access, 'tree.manage', node.id);
  const canRemove = node !== null && can(access, 'tree.manage', node.parentId);
  const title = node ? node.name : 'C-level';

  return (
    <Dialog title={`Settings for ${title}`} onClose={onClose} wide>
      <div className="grid gap-5">
        {node && (
          <div className="grid gap-1">
            <Label htmlFor="group-name">
              Name{' '}
              <span className="font-normal text-muted-foreground">({KIND_LABELS[node.kind]})</span>
            </Label>
            <Input
              id="group-name"
              value={name}
              disabled={!canRename}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        )}

        {lists.map((l) => {
          const gone = new Set(removes[l.key] ?? []);
          const shown = [...l.holders.filter((p) => !gone.has(p.id)), ...(adds[l.key] ?? [])];
          const full = l.limit !== undefined && shown.length >= l.limit;
          const offered = data.people.filter((p) => data.unassigned(p) && !added.has(p.id));
          // A team only offers coordinators once it is big enough (or already has one).
          if (
            l.key === 'coordinator' &&
            node?.kind === 'team' &&
            l.holders.length === 0 &&
            data.members(node.id).length <= coordinatorTeamSize
          ) {
            return null;
          }
          return (
            <section key={l.key} className="grid gap-2" aria-label={l.title}>
              <h3 className="text-sm font-medium">{l.title}</h3>
              {shown.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="grid gap-1">
                  {shown.map((p) => {
                    const isNew = (adds[l.key] ?? []).some((a) => a.id === p.id);
                    return (
                      <li key={p.id} className="grid gap-1">
                        <div className="flex items-center justify-between gap-2 text-sm">
                          <span className="min-w-0 truncate">
                            {p.displayName} <span className="text-muted-foreground">{p.email}</span>
                            {isNew && (
                              <span className="ml-2 text-xs text-teal-700 dark:text-teal-400">
                                will be added
                              </span>
                            )}
                          </span>
                          {l.editable && (
                            <span className="flex shrink-0 gap-1">
                              {node && !isNew && access.globalAdmin && (
                                <Button
                                  variant="ghost"
                                  onClick={() => setMovingId(movingId === p.id ? null : p.id)}
                                  aria-label={`Move ${p.displayName}`}
                                >
                                  Move…
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                aria-label={`Remove ${p.displayName} from ${l.title}`}
                                onClick={() => {
                                  if (isNew) {
                                    setAdds({
                                      ...adds,
                                      [l.key]: (adds[l.key] ?? []).filter((a) => a.id !== p.id),
                                    });
                                  } else {
                                    setRemoves({
                                      ...removes,
                                      [l.key]: [...(removes[l.key] ?? []), p.id],
                                    });
                                  }
                                }}
                              >
                                Remove
                              </Button>
                            </span>
                          )}
                        </div>
                        {p.canTitle && !isNew && (
                          <Input
                            aria-label={`Job title for ${p.displayName}`}
                            placeholder="Job title (for example CEO)"
                            maxLength={60}
                            className="h-8 text-sm"
                            value={titles[p.id] ?? p.jobTitle ?? ''}
                            onChange={(e) => setTitles({ ...titles, [p.id]: e.target.value })}
                          />
                        )}
                        {movingId === p.id && (
                          <MoveSection person={p} onMoved={() => setMovingId(null)} />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {l.editable && !full && offered.length > 0 && (
                <PersonPicker
                  confirm
                  label={`Add to ${l.title}`}
                  placeholder="Type a name to add…"
                  people={offered}
                  value={null}
                  onPick={(picked) => {
                    const person = offered.find((o) => o.id === picked.id);
                    if (person) setAdds({ ...adds, [l.key]: [...(adds[l.key] ?? []), person] });
                  }}
                />
              )}
            </section>
          );
        })}

        {node && access.globalAdmin && visibility.data && (
          <GroupAccess
            nodeId={node.id}
            name={node.name}
            settings={visibility.data}
            draft={accessDraft}
            onDraft={setAccessDraft}
          />
        )}

        {(canAddBelow || canRemove || (node && access.globalAdmin)) && node && (
          <div className="grid gap-2.5 border-t pt-2.5">
            {canAddBelow && <AddNodeForm parent={node} onAdded={() => undefined} />}
            {access.globalAdmin && <MoveNodeForm node={node} />}
            {canRemove && (
              <div className="grid gap-2">
                <Button
                  variant="outline"
                  className="justify-self-start text-destructive"
                  disabled={remove.isPending}
                  onClick={() => {
                    if (window.confirm(`Remove ${node.name}?`)) {
                      remove.mutate(undefined, { onSuccess: onClose });
                    }
                  }}
                >
                  Remove {node.name}
                </Button>
                <p className="text-xs text-muted-foreground">
                  Only an empty {node.kind} can be removed.
                </p>
                <FormError error={remove.error} />
              </div>
            )}
          </div>
        )}

        <FormError error={save.error} />
        <div className="mt-2 flex justify-end gap-2 border-t pt-2.5">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="save"
            disabled={changeCount === 0 || save.isPending}
            onClick={() => save.mutate()}
          >
            Save
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
