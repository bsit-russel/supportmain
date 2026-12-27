import type {
  GroupAccessRequest,
  GroupWork,
  TeamAccess,
  VisibilitySettings,
} from '@supportmain/shared';
import { X } from 'lucide-react';
import { PersonPicker } from '@/components/person-picker';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { KIND_LABELS } from './tree-data';

type Kind = 'service' | 'project';
type Access = Omit<TeamAccess, 'nodeId'>;

const SWITCHES: { kind: Kind; label: string }[] = [
  { kind: 'service', label: 'Service tickets' },
  { kind: 'project', label: 'Project tickets' },
];

/** The groups above one, nearest first. */
export function groupsAbove(groups: readonly GroupWork[], id: string): GroupWork[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const out: GroupWork[] = [];
  const seen = new Set([id]);
  for (let at = byId.get(id)?.parentId ?? null; at && !seen.has(at);) {
    seen.add(at);
    const group = byId.get(at);
    if (!group) break;
    out.push(group);
    at = group.parentId;
  }
  return out;
}

/** What the draft would change for this group; null when nothing differs from what is saved. */
export function accessChanges(
  settings: VisibilitySettings | undefined,
  nodeId: string,
  draft: GroupAccessRequest,
): GroupAccessRequest | null {
  const group = settings?.groups.find((g) => g.id === nodeId);
  if (!settings || !group) return null;
  const out: GroupAccessRequest = {};
  for (const { kind } of SWITCHES) {
    if (draft[kind] !== undefined && draft[kind] !== group[kind]) out[kind] = draft[kind];
  }
  if (draft.teamAccess) {
    const key = (list: readonly Access[]) =>
      list
        .map((a) => `${a.targetId} ${a.open} ${a.edit}`)
        .sort()
        .join('\n');
    const saved = settings.teamAccess.filter((a) => a.nodeId === nodeId);
    if (key(saved) !== key(draft.teamAccess)) out.teamAccess = draft.teamAccess;
  }
  return Object.keys(out).length ? out : null;
}

export const accessWords = (a: { open: boolean; edit: boolean }) =>
  a.edit ? 'see, open and change' : a.open ? 'see and open' : 'see';

/**
 * The part of a group's spanner window that says which tickets its people work: the Service and
 * Project switches, and which other groups' tickets they may also see, open or change. Super
 * admins only; drafted here and applied by the window's Save.
 */
export function GroupAccess({
  nodeId,
  name,
  settings,
  draft,
  onDraft,
}: {
  nodeId: string;
  name: string;
  settings: VisibilitySettings;
  draft: GroupAccessRequest;
  onDraft: (draft: GroupAccessRequest) => void;
}) {
  const group = settings.groups.find((g) => g.id === nodeId);
  if (!group) return null;
  const above = groupsAbove(settings.groups, nodeId);
  const nameOf = new Map(settings.groups.map((g) => [g.id, g.name]));
  const list: Access[] =
    draft.teamAccess ??
    settings.teamAccess
      .filter((a) => a.nodeId === nodeId)
      .map(({ targetId, open, edit }) => ({ targetId, open, edit }));
  const setList = (teamAccess: Access[]) => onDraft({ ...draft, teamAccess });
  const setOne = (targetId: string, change: Partial<Access>) =>
    setList(list.map((a) => (a.targetId === targetId ? { ...a, ...change } : a)));
  const taken = new Set([nodeId, ...list.map((a) => a.targetId)]);
  const inherited = above.flatMap((g) =>
    settings.teamAccess.filter((a) => a.nodeId === g.id).map((a) => ({ ...a, from: g.name })),
  );

  return (
    <>
      <section className="grid gap-2 border-t pt-2.5" aria-label="Works on">
        <div className="grid gap-0.5">
          <h3 className="text-sm font-medium">Works on</h3>
          <p className="text-xs text-muted-foreground">
            Which tickets {name} and the groups below it work. A kind that is off is hidden from
            them, except a ticket assigned to them.
          </p>
        </div>
        {SWITCHES.map(({ kind, label }) => {
          const own = draft[kind] === undefined ? group[kind] : draft[kind];
          const source = above.find((g) => g[kind] !== null);
          return (
            <label key={kind} className="flex items-center justify-between gap-2 text-sm">
              {label}
              <Select
                className="w-64"
                value={own === null ? '' : own ? 'on' : 'off'}
                onChange={(e) =>
                  onDraft({
                    ...draft,
                    [kind]: e.target.value === '' ? null : e.target.value === 'on',
                  })
                }
              >
                <option value="">
                  {source
                    ? `Same as ${source.name} (${source[kind] ? 'on' : 'off'})`
                    : 'As the Visibility table says'}
                </option>
                <option value="on">On</option>
                <option value="off">Off</option>
              </Select>
            </label>
          );
        })}
      </section>

      <section className="grid gap-2 border-t pt-2.5" aria-label="Also allowed to">
        <div className="grid gap-0.5">
          <h3 className="text-sm font-medium">Also allowed to</h3>
          <p className="text-xs text-muted-foreground">
            Other groups’ tickets, of both kinds, that {name} and the groups below it may work with
            too. This only adds access. Assigning stays with each group’s own people.
          </p>
        </div>
        {list.length > 0 && (
          <ul className="grid gap-1">
            {list.map((a) => {
              const target = nameOf.get(a.targetId) ?? 'A removed group';
              return (
                <li
                  key={a.targetId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border px-2 py-1 text-sm"
                >
                  <span className="min-w-0 flex-1 truncate">{target}</span>
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked disabled aria-label={`${target}: see`} />
                    See
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={a.open}
                      aria-label={`${target}: open`}
                      onChange={(e) =>
                        setOne(a.targetId, {
                          open: e.target.checked,
                          edit: e.target.checked && a.edit,
                        })
                      }
                    />
                    Open
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={a.edit}
                      aria-label={`${target}: change`}
                      onChange={(e) =>
                        setOne(a.targetId, {
                          edit: e.target.checked,
                          open: e.target.checked || a.open,
                        })
                      }
                    />
                    Change
                  </label>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove access to ${target}`}
                    onClick={() => setList(list.filter((x) => x.targetId !== a.targetId))}
                  >
                    <X className="size-4" aria-hidden />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {inherited.map((a) => (
          <p key={`${a.nodeId} ${a.targetId}`} className="text-xs text-muted-foreground">
            From {a.from}: {accessWords(a)} tickets of {nameOf.get(a.targetId)}.
          </p>
        ))}
        <PersonPicker
          confirm
          label="Add a group"
          placeholder="Type a group’s name…"
          people={settings.groups
            .filter((g) => !taken.has(g.id))
            .map((g) => ({ id: g.id, displayName: g.name, detail: KIND_LABELS[g.kind] }))}
          value={null}
          onPick={(picked) => setList([...list, { targetId: picked.id, open: true, edit: false }])}
        />
      </section>
    </>
  );
}
