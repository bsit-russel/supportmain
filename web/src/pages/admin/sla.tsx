import type { SlaRecipient, SlaSettingsView, UpdateSlaSettingsRequest } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { CollapsibleSection } from '@/components/collapsible-section';
import { SaveBar } from '@/components/save-bar';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { HoursEditor, TargetsEditor } from '../sla/editors';

const PATH = '/sla/settings';

const WHO: { who: SlaRecipient; label: string }[] = [
  { who: 'assignee', label: 'The agent' },
  { who: 'team_lead', label: 'Team lead' },
  { who: 'manager', label: 'Manager' },
  { who: 'executive', label: 'Executive' },
  { who: 'coordinator', label: 'Coordinator' },
];

type Draft = UpdateSlaSettingsRequest;
const toDraft = (view: SlaSettingsView): Draft => ({
  targets: view.targets,
  hours: view.hours,
  amberPercent: view.amberPercent,
  redPercent: view.redPercent,
  amberNotify: view.amberNotify,
  redNotify: view.redNotify,
  breachNotify: view.breachNotify,
});

/**
 * Admin, SLA: the default targets, business hours and warnings. A customer can override the
 * targets and hours on its own Customers page. Super admins only.
 */
export function SlaTab() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['sla-settings'],
    queryFn: () => api<SlaSettingsView>(PATH),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const save = useMutation({
    mutationFn: (body: Draft) =>
      api<SlaSettingsView>(PATH, { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['sla-settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['sla-company'] });
      setDraft(null);
    },
  });
  if (!settings.data) return settings.error ? <FormError error={settings.error} /> : null;
  const value = draft ?? toDraft(settings.data);
  const set = (patch: Partial<Draft>) => setDraft({ ...value, ...patch });
  const notify = (
    key: 'amberNotify' | 'redNotify' | 'breachNotify',
    who: SlaRecipient,
    on: boolean,
  ) =>
    set({
      [key]: WHO.map((w) => w.who).filter((x) => (x === who ? on : value[key].includes(x))),
    });
  const percentBad = !(
    value.amberPercent >= 1 &&
    value.amberPercent < value.redPercent &&
    value.redPercent <= 99
  );

  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        Every service ticket gets a first-response clock and a resolution clock from its priority.
        They count only while the ticket is New or In progress, and pause on Awaiting reply and On
        hold. These are the defaults for every customer; a customer can override any priority, or
        its business hours, on its own page under Customers. Times below are in the organisation’s
        time zone ({settings.data.timeZone}).
      </p>
      <div className="rounded-lg border p-2.5">
        <CollapsibleSection id="sla-targets" title="Default targets" defaultOpen>
          <TargetsEditor
            name="Default"
            targets={value.targets}
            onChange={(targets) => set({ targets })}
          />
          <p className="text-xs text-muted-foreground">
            “Business hours” counts only the hours below. “24/7” counts every minute, for break-fix
            customers.
          </p>
        </CollapsibleSection>
      </div>
      <div className="rounded-lg border p-2.5">
        <CollapsibleSection id="sla-hours" title="Business hours">
          <HoursEditor
            name="Default hours"
            value={value.hours}
            onChange={(hours) => set({ hours })}
          />
        </CollapsibleSection>
      </div>
      <div className="rounded-lg border p-2.5">
        <CollapsibleSection id="sla-warnings" title="Warnings">
          <p className="text-sm text-muted-foreground">
            Three warnings go out as the time on a clock runs down: yellow, amber, and breached
            (red) at 100%. Choose who each one tells.
          </p>
          <div className="flex flex-wrap gap-2.5">
            <label className="grid gap-1 text-sm">
              Yellow at (%)
              <Input
                type="number"
                className="w-24"
                min={1}
                max={98}
                value={value.amberPercent}
                onChange={(e) => set({ amberPercent: Number(e.target.value) })}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Amber at (%)
              <Input
                type="number"
                className="w-24"
                min={2}
                max={99}
                value={value.redPercent}
                onChange={(e) => set({ redPercent: Number(e.target.value) })}
              />
            </label>
          </div>
          {percentBad && (
            <p role="alert" className="text-sm text-destructive">
              Yellow has to come before amber, and both below 100.
            </p>
          )}
          <table className="w-full max-w-xl text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th scope="col" className="py-1.5 pr-2 font-normal">
                  Who is told
                </th>
                <th scope="col" className="px-2 py-1.5 text-center font-normal">
                  Yellow
                </th>
                <th scope="col" className="px-2 py-1.5 text-center font-normal">
                  Amber
                </th>
                <th scope="col" className="px-2 py-1.5 text-center font-normal">
                  Breached (red)
                </th>
              </tr>
            </thead>
            <tbody>
              {WHO.map(({ who, label }) => (
                <tr key={who} className="border-b last:border-0">
                  <th scope="row" className="py-1.5 pr-2 text-left font-normal">
                    {label}
                  </th>
                  {(
                    [
                      ['amberNotify', 'amber'],
                      ['redNotify', 'red'],
                      ['breachNotify', 'breached'],
                    ] as const
                  ).map(([key, stage]) => (
                    <td key={key} className="px-2 py-1.5 text-center">
                      <input
                        type="checkbox"
                        checked={value[key].includes(who)}
                        aria-label={`${label} is told when ${stage}`}
                        onChange={(e) => notify(key, who, e.target.checked)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-muted-foreground">
            The manager and executive are the ones above the ticket’s team; a ticket in the
            Unassigned pool tells the coordinators. Nobody is told twice.
          </p>
        </CollapsibleSection>
      </div>
      <FormError error={save.error} />
      <SaveBar
        dirty={!!draft}
        pending={save.isPending}
        saved={save.isSuccess}
        disabled={percentBad}
        onSave={() => draft && save.mutate(draft)}
        onUndo={() => setDraft(null)}
      />
    </div>
  );
}
