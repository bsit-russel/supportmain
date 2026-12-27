import type {
  VisibilityGroup,
  VisibilityRule,
  VisibilityRules,
  VisibilitySettings,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { useInPageSave, usePageSave } from '@/components/page-save';
import { SaveBar } from '@/components/save-bar';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';

const PATH = '/admin/visibility';

const GROUPS: {
  group: VisibilityGroup;
  label: string;
  hint?: string;
  /** A row with a say over one kind of ticket only. */
  only?: 'service' | 'project';
}[] = [
  { group: 'c_level', label: 'C-level' },
  { group: 'executive', label: 'Executives' },
  { group: 'lead', label: 'Managers' },
  { group: 'team_lead', label: 'Team leads' },
  { group: 'coordinator', label: 'Coordinators' },
  { group: 'member', label: 'Team members' },
  {
    group: 'service_work',
    label: 'Service work',
    hint: 'Teams set to On for service tickets. Adds to their other groups.',
    only: 'service',
  },
  {
    group: 'project_work',
    label: 'Project work',
    hint: 'Teams set to On for project tickets. Adds to their other groups.',
    only: 'project',
  },
];
/** The groups that come from a person's place, which abilities can be given to. */
const PLACE_GROUPS = GROUPS.filter((g) => !g.only);

const KINDS = [
  { kind: 'service', label: 'Service tickets' },
  { kind: 'project', label: 'Project tickets' },
] as const;

const ACTIONS = [
  { action: 'see', label: 'See' },
  { action: 'open', label: 'Open' },
  { action: 'edit', label: 'Change' },
] as const;

/** Opening needs seeing, and changing needs opening, so the boxes follow each other. */
function toggled(rule: VisibilityRule, action: keyof VisibilityRule, on: boolean): VisibilityRule {
  const next = { ...rule, [action]: on };
  if (on) {
    if (action === 'edit') next.open = true;
    if (action !== 'see') next.see = true;
  } else {
    if (action === 'see') next.open = false;
    if (action !== 'edit') next.edit = false;
  }
  return next;
}

/**
 * Which kinds of ticket each group may see in lists, open and change, on top of the usual rule
 * that only a ticket's own team changes it. Also which groups hold the extra abilities, and an
 * overview of the access teams have to each other's tickets. Super admins only.
 */
export function VisibilitySettingsSection() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['admin-visibility'],
    queryFn: () => api<VisibilitySettings>(PATH),
  });
  // What's ticked, until saved; null shows what is saved.
  const [draft, setDraft] = useState<VisibilityRules | null>(null);
  /** People whose old project work mark is to be taken off. */
  const [unmarked, setUnmarked] = useState<string[]>([]);
  const [customerDraft, setCustomerDraft] = useState<VisibilityGroup[] | null>(null);
  const [spamDraft, setSpamDraft] = useState<VisibilityGroup[] | null>(null);
  const [financeDraft, setFinanceDraft] = useState<{
    view: VisibilityGroup[];
    edit: VisibilityGroup[];
  } | null>(null);
  const saved = (data: VisibilitySettings) => {
    queryClient.setQueryData(['admin-visibility'], data);
    // What people may open and change comes from the access summary.
    void queryClient.invalidateQueries({ queryKey: ['access'] });
    void queryClient.invalidateQueries({ queryKey: ['tickets'] });
  };
  const dirty =
    draft !== null ||
    unmarked.length > 0 ||
    customerDraft !== null ||
    spamDraft !== null ||
    financeDraft !== null;
  const save = useMutation({
    mutationFn: async () => {
      let data = settings.data!;
      if (draft) {
        const { global_admin: always, ...editable } = draft;
        void always;
        data = await api<VisibilitySettings>(`${PATH}/rules`, {
          method: 'PUT',
          body: JSON.stringify({ rules: editable }),
        });
      }
      if (spamDraft) {
        data = await api<VisibilitySettings>(`${PATH}/spam`, {
          method: 'PUT',
          body: JSON.stringify({ groups: spamDraft }),
        });
      }
      if (financeDraft) {
        data = await api<VisibilitySettings>(`${PATH}/finance`, {
          method: 'PUT',
          body: JSON.stringify(financeDraft),
        });
      }
      if (customerDraft) {
        data = await api<VisibilitySettings>(`${PATH}/customers`, {
          method: 'PUT',
          body: JSON.stringify({ groups: customerDraft }),
        });
      }
      for (const id of unmarked) {
        data = await api<VisibilitySettings>(`${PATH}/project-work/${id}`, { method: 'DELETE' });
      }
      return data;
    },
    onSuccess: (data) => {
      saved(data);
      setDraft(null);
      setUnmarked([]);
      setCustomerDraft(null);
      setSpamDraft(null);
      setFinanceDraft(null);
    },
  });
  const undo = () => {
    setDraft(null);
    setUnmarked([]);
    setCustomerDraft(null);
    setSpamDraft(null);
    setFinanceDraft(null);
  };
  // On the Settings page the one bar saves this together with the other sections.
  const inPage = useInPageSave();
  usePageSave('visibility', { dirty, save: () => save.mutateAsync(), undo });

  if (!settings.data) return settings.error ? <FormError error={settings.error} /> : null;
  const rules = draft ?? settings.data.rules;
  const people = settings.data.people.filter((p) => !unmarked.includes(p.id));
  const groupName = new Map(settings.data.groups.map((g) => [g.id, g.name]));
  const customersOn = customerDraft ?? settings.data.customerGroups;
  const spamOn = spamDraft ?? settings.data.spamGroups;
  const finance = financeDraft ?? {
    view: settings.data.financeViewGroups,
    edit: settings.data.financeEditGroups,
  };
  const financeChange = (group: VisibilityGroup, action: 'view' | 'edit', on: boolean) => {
    const without = (list: VisibilityGroup[]) => list.filter((g) => g !== group);
    const view =
      action === 'view'
        ? on
          ? [...without(finance.view), group]
          : without(finance.view)
        : finance.view;
    // Changing needs seeing: ticking Change ticks See, and unticking See unticks Change.
    const edit =
      action === 'edit'
        ? on
          ? [...without(finance.edit), group]
          : without(finance.edit)
        : on
          ? finance.edit
          : without(finance.edit);
    setFinanceDraft({
      view: action === 'edit' && on && !view.includes(group) ? [...view, group] : view,
      edit,
    });
  };
  const change = (
    group: VisibilityGroup,
    kind: 'service' | 'project',
    action: keyof VisibilityRule,
    on: boolean,
  ) =>
    setDraft({
      ...rules,
      [group]: { ...rules[group], [kind]: toggled(rules[group][kind], action, on) },
    });

  return (
    <section className="grid gap-2.5 rounded-lg border p-2.5 lg:col-span-2">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">Visibility</h2>
        <p className="text-sm text-muted-foreground">
          Choose what each group may do with each kind of ticket. Changing also needs the usual
          rule: only the ticket’s own team and its assignee change it. Someone in several groups
          gets the most any of them allows. Super admins always keep full access.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left">
              <th scope="col" className="py-2 pr-2.5 font-medium">
                Group
              </th>
              {KINDS.map(({ kind, label }) => (
                <th
                  key={kind}
                  scope="colgroup"
                  colSpan={3}
                  className="px-2 py-2 text-center font-medium"
                >
                  {label}
                </th>
              ))}
            </tr>
            <tr className="border-b text-xs text-muted-foreground">
              <th />
              {KINDS.flatMap(({ kind }) =>
                ACTIONS.map(({ action, label }) => (
                  <th key={kind + action} scope="col" className="px-2 py-1 text-center font-normal">
                    {label}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            <tr className="border-b">
              <th scope="row" className="py-2 pr-2.5 text-left font-normal">
                Super admins
                <span className="block text-xs text-muted-foreground">Always everything.</span>
              </th>
              {KINDS.flatMap(({ kind }) =>
                ACTIONS.map(({ action }) => (
                  <td key={kind + action} className="px-2 py-2 text-center">
                    <input
                      type="checkbox"
                      checked
                      disabled
                      aria-label={`Super admins, ${kind}, ${action}`}
                    />
                  </td>
                )),
              )}
            </tr>
            {GROUPS.map(({ group, label, hint, only }) => (
              <tr key={group} className="border-b last:border-0">
                <th scope="row" className="py-2 pr-2.5 text-left font-normal">
                  {label}
                  {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
                </th>
                {KINDS.flatMap(({ kind, label: kindLabel }) =>
                  ACTIONS.map(({ action, label: actionLabel }) => (
                    <td key={kind + action} className="px-2 py-2 text-center">
                      {(!only || only === kind) && (
                        <input
                          type="checkbox"
                          checked={rules[group][kind][action]}
                          aria-label={`${label}: ${actionLabel} ${kindLabel.toLowerCase()}`}
                          onChange={(e) => change(group, kind, action, e.target.checked)}
                        />
                      )}
                    </td>
                  )),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid gap-2 border-t pt-2.5">
        <div className="grid gap-1">
          <h3 className="font-semibold">Who may mark email tickets as spam</h3>
          <p className="text-sm text-muted-foreground">
            Marking as spam cancels the ticket and blocks the sender, so by default only
            coordinators and managers and above may. Super admins always may. Blocking a known
            customer’s address stays with super admins.
          </p>
        </div>
        <GroupTicks value={spamOn} onChange={setSpamDraft} />
      </div>
      <div className="grid gap-2 border-t pt-2.5">
        <div className="grid gap-1">
          <h3 className="font-semibold">Who may manage customers and sites</h3>
          <p className="text-sm text-muted-foreground">
            Add and change customers, their domains, contacts and sites. Hourly rates, amounts and
            the price per km come with it, so a group you tick sees those too. By default
            coordinators and managers and above may. Super admins always may.
          </p>
        </div>
        <GroupTicks value={customersOn} onChange={setCustomerDraft} />
      </div>
      <div className="grid gap-2 border-t pt-2.5">
        <div className="grid gap-1">
          <h3 className="font-semibold">Who may see and change agreements</h3>
          <p className="text-sm text-muted-foreground">
            The Agreements table in Billing holds each customer’s finance details (amounts, billing
            cycle, dates). By default only managers, executives and C-level see it. Tick the groups
            that may see it, and which of those may also change it; finance staff just need to sit
            in a group you tick. Super admins always may.
          </p>
        </div>
        <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {PLACE_GROUPS.map(({ group, label }) => (
            <div key={group} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="w-28">{label}</span>
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={finance.view.includes(group)}
                  aria-label={`${label}: see agreements`}
                  onChange={(e) => financeChange(group, 'view', e.target.checked)}
                />
                See
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={finance.edit.includes(group)}
                  aria-label={`${label}: change agreements`}
                  onChange={(e) => financeChange(group, 'edit', e.target.checked)}
                />
                Change
              </label>
            </div>
          ))}
        </div>
      </div>
      <div className="grid gap-2 border-t pt-2.5">
        <div className="grid gap-1">
          <h3 className="font-semibold">Access between teams</h3>
          <p className="text-sm text-muted-foreground">
            Which groups may also work with another group’s tickets, on top of everything above.
            Change it in the group’s own settings: Admin, Departments and teams, the spanner on its
            box. Whether it works on service and project tickets is set there too.
          </p>
        </div>
        {settings.data.teamAccess.length === 0 ? (
          <p className="text-sm">No group has access to another group’s tickets.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full max-w-3xl text-sm">
              <thead>
                <tr className="border-b text-left">
                  <th scope="col" className="py-2 pr-2.5 font-medium">
                    Group
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Also works with tickets of
                  </th>
                  {ACTIONS.map(({ action, label }) => (
                    <th key={action} scope="col" className="px-2 py-2 text-center font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {settings.data.teamAccess.map((a) => (
                  <tr key={`${a.nodeId} ${a.targetId}`} className="border-b last:border-0">
                    <th scope="row" className="py-2 pr-2.5 text-left font-normal">
                      {groupName.get(a.nodeId)}
                    </th>
                    <td className="px-2 py-2">{groupName.get(a.targetId)}</td>
                    {[true, a.open, a.edit].map((on, i) => (
                      <td key={ACTIONS[i]!.action} className="px-2 py-2 text-center">
                        {on ? 'Yes' : 'No'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {people.length > 0 && (
        <div className="grid gap-2 border-t pt-2.5">
          <div className="grid gap-1">
            <h3 className="font-semibold">People marked by name for project work</h3>
            <p className="text-sm text-muted-foreground">
              From before teams had Service and Project switches. They work both kinds, whatever
              their team’s switches say. Remove a name to let their team decide; this list
              disappears once it is empty.
            </p>
          </div>
          <ul className="grid max-w-sm gap-1">
            {people.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between rounded border px-2 py-1 text-sm"
              >
                {p.displayName}
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${p.displayName} from project work`}
                  onClick={() => setUnmarked([...unmarked, p.id])}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <FormError error={save.error} />
      {!inPage && (
        <SaveBar
          dirty={dirty}
          pending={save.isPending}
          saved={save.isSuccess}
          onSave={() => save.mutate()}
          onUndo={undo}
        />
      )}
    </section>
  );
}

/** A tick per group, for an ability a group either has or doesn't. */
function GroupTicks({
  value,
  onChange,
}: {
  value: VisibilityGroup[];
  onChange: (groups: VisibilityGroup[]) => void;
}) {
  return (
    <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
      {PLACE_GROUPS.map(({ group, label }) => (
        <label key={group} className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value.includes(group)}
            onChange={(e) =>
              onChange(e.target.checked ? [...value, group] : value.filter((g) => g !== group))
            }
          />
          {label}
        </label>
      ))}
    </div>
  );
}
