import type { AccessSummary } from '@supportmain/shared';
import { Pencil, Wrench } from 'lucide-react';
import { useRef, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { PlusLabel } from '@/components/plus-label';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { can, canAnywhere } from '@/lib/access';
import { useDragPan } from '@/lib/drag-pan';
import { StatusDot } from '@/components/status-dot';
import { usePresence } from '@/lib/presence';
import { cn } from '@/lib/utils';
import { AddNodeForm, canEditGroup, GroupEditor } from './group-editor';
import { usePeople, useTree } from './shared';
import { SettingsPopup, type SignatureTarget } from './signature-popup';
import { orgRows, treeData, type OrgRow, type TreeData } from './tree-data';

export { MoveNodeForm } from './group-editor';
export { orgRows, treeData, type OrgRow } from './tree-data';
export type { Placement } from './tree-data';

/**
 * The management tree as an organogram. Hovering a box shows a pencil
 * (signature) and a spanner (group settings).
 */
export function TeamsTab({ access }: { access: AccessSummary }) {
  const tree = useTree();
  const people = usePeople('teams', canAnywhere(access, 'people.manage'));
  const [orgSettings, setOrgSettings] = useState(false);
  const [addingTop, setAddingTop] = useState(false);

  if (tree.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (tree.isError) return <FormError error={tree.error} />;

  const data = treeData(tree.data, people.data ?? []);

  return (
    <div className="grid gap-2.5">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {access.globalAdmin && (
          <Button variant="outline" onClick={() => setOrgSettings(true)}>
            <Wrench aria-hidden="true" />
            Organisation signature
          </Button>
        )}
        {can(access, 'tree.manage', null) && (
          <Button variant="outline" onClick={() => setAddingTop(true)}>
            <PlusLabel />
            <span aria-hidden="true">Division</span>
          </Button>
        )}
      </div>

      {orgSettings && (
        <SettingsPopup
          title="Organisation"
          targets={[{ path: 'organisation', label: 'The whole organisation' }]}
          onClose={() => setOrgSettings(false)}
        />
      )}
      {addingTop && (
        <Dialog title="Add at the top" onClose={() => setAddingTop(false)}>
          <AddNodeForm parent={null} onAdded={() => setAddingTop(false)} />
        </Dialog>
      )}
      <Organogram data={data} access={access} />
    </div>
  );
}

/** The structure as an organogram of people. Hover a box for its pencil (signature) and spanner (settings) buttons. */
export function Organogram({
  data,
  access,
  readOnly = false,
}: {
  data: TreeData;
  access: AccessSummary;
  /** The version every staff member sees: no pencil, spanner or editing windows. */
  readOnly?: boolean;
}) {
  const panRef = useRef<HTMLDivElement>(null);
  const presence = usePresence();
  const rows = orgRows(data, !readOnly && can(access, 'tree.manage', null));
  const [settings, setSettings] = useState<{
    title: string;
    targets: SignatureTarget[];
  } | null>(null);
  const [editing, setEditing] = useState<{ nodeId: string | null } | null>(null);

  /** What a box's pencil button (the signature) can change, or null when this person may change nothing there. */
  const settingsFor = (row: OrgRow) => {
    const targets: SignatureTarget[] = [];
    if (row.member) {
      if (!row.node || !can(access, 'people.manage', row.node.id)) return null;
      for (const p of row.people ?? []) {
        targets.push({ path: `users/${p.id}`, label: p.name });
      }
      return { title: row.names.join(', '), targets };
    }
    if (!row.node) {
      // The top box: the organisation's own signature, which every group falls back to.
      if (!access.globalAdmin) return null;
      targets.push({ path: 'organisation', label: 'The whole organisation' });
    } else {
      if (!can(access, 'people.manage', row.node.id) && !access.globalAdmin) return null;
      targets.push({ path: `nodes/${row.node.id}`, label: `${row.node.name} (everyone in it)` });
      for (const p of row.people ?? []) {
        targets.push({ path: `users/${p.id}`, label: p.name });
      }
    }
    return { title: row.node?.name ?? 'Organisation', targets };
  };

  useDragPan(panRef, rows.length > 0);

  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">No departments or teams yet.</p>;
  }

  const box = (row: OrgRow) => {
    // The pencil is the email signature; the spanner opens the group's settings window.
    const signature = readOnly ? null : settingsFor(row);
    // A members box edits the group they are in; the C-level box edits C-level.
    const editNode = row.node;
    const spanner = !readOnly && canEditGroup(editNode, access);
    const label = row.member ? `${row.node?.name ?? ''} members` : (row.node?.name ?? 'C-level');
    return (
      <li key={row.key}>
        <div
          className={cn(
            'group relative grid min-h-24 content-start gap-0.5 rounded-md border bg-card p-2 pb-10 text-center shadow-xs',
            row.member ? 'w-48' : 'w-56',
          )}
        >
          {/* The title first, then the names, the same in every block. */}
          <span className="text-xs font-medium text-muted-foreground">{row.role}</span>
          {row.lines.length > 0 ? (
            <div className="grid gap-0.5 text-sm">
              {row.lines.map((line, i) => {
                const status = presence[row.lineIds[i] ?? ''];
                return (
                  <span key={`${i}:${line}`} className="break-words">
                    {status && <StatusDot status={status} className="mr-1.5" />}
                    {line}
                  </span>
                );
              })}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground italic">{row.empty}</span>
          )}
          {(spanner || (signature && signature.targets.length > 0)) && (
            <div className="absolute bottom-1 left-1/2 flex -translate-x-1/2 gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
              {signature && signature.targets.length > 0 && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  aria-label={`Signature for ${signature.title}`}
                  title="Signature"
                  onClick={() => setSettings(signature)}
                >
                  <Pencil aria-hidden="true" className="size-4" />
                </Button>
              )}
              {spanner && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  aria-label={`Settings for ${label}`}
                  title="Settings"
                  onClick={() => setEditing({ nodeId: editNode?.id ?? null })}
                >
                  <Wrench aria-hidden="true" className="size-4" />
                </Button>
              )}
            </div>
          )}
        </div>
        {row.children.length > 0 && <ul>{row.children.map(box)}</ul>}
      </li>
    );
  };

  return (
    <>
      <div
        ref={panRef}
        className="max-h-[75vh] cursor-grab overflow-auto rounded-md border p-2.5 pt-4 select-none data-[panning=true]:cursor-grabbing"
        aria-label="Organogram"
      >
        <div className="organogram mx-auto w-max">
          <ul>{rows.map(box)}</ul>
        </div>
      </div>
      {settings && (
        <SettingsPopup
          title={settings.title}
          targets={settings.targets}
          onClose={() => setSettings(null)}
        />
      )}
      {editing && (
        <GroupEditor
          node={data.nodes.find((n) => n.id === editing.nodeId) ?? null}
          data={data}
          access={access}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
