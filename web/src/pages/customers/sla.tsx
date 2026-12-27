import type {
  CompanySlaView,
  SlaHours,
  SlaSettingsView,
  SlaTarget,
  WorkItemPriority,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { CollapsibleSection } from '@/components/collapsible-section';
import { usePageSave } from '@/components/page-save';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { HoursEditor, TargetsEditor } from '../sla/editors';

interface Draft {
  /** Priorities this customer sets itself, with their targets. */
  own: Map<WorkItemPriority, SlaTarget>;
  /** The customer's own opening hours, or null to follow the default. */
  hours: SlaHours | null;
}

const fromView = (v: CompanySlaView): Draft => ({
  own: new Map(v.overrides.map((o) => [o.priority, o])),
  hours: v.ownHours,
});

/**
 * A customer's SLA: which priorities and opening hours it sets for itself. Everyone who works
 * tickets can see what applies; only super admins change it (SLA policy is an organisation
 * setting). Anything not set here follows the defaults under Admin, SLA.
 */
export function CompanySla({ companyId }: { companyId: string }) {
  return (
    <CollapsibleSection id="sla" title="Service level agreement (SLA)">
      <CompanySlaBody companyId={companyId} />
    </CollapsibleSection>
  );
}

function CompanySlaBody({ companyId }: { companyId: string }) {
  const access = useAccess();
  const canEdit = canAnywhere(access.data, 'organisation.configure');
  const queryClient = useQueryClient();
  const key = ['sla-company', companyId];
  const view = useQuery({
    queryKey: key,
    queryFn: () => api<CompanySlaView>(`/sla/companies/${companyId}`),
  });
  const defaults = useQuery({
    queryKey: ['sla-settings'],
    queryFn: () => api<SlaSettingsView>('/sla/settings'),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const save = useMutation({
    mutationFn: (d: Draft) =>
      api<CompanySlaView>(`/sla/companies/${companyId}`, {
        method: 'PUT',
        body: JSON.stringify({ overrides: [...d.own.values()], ownHours: d.hours }),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(key, saved);
      setDraft(null);
    },
  });
  usePageSave('customer-sla', {
    dirty: canEdit && !!draft,
    save: () => (draft ? save.mutateAsync(draft) : Promise.resolve()),
    undo: () => setDraft(null),
  });
  if (!view.data || !defaults.data) {
    return view.error ? <FormError error={view.error} /> : null;
  }
  const current = draft ?? fromView(view.data);
  // What each row shows: the customer's own targets, else what applies from the default.
  const shown = view.data.effective.map(
    (e) => current.own.get(e.priority) ?? defaultFor(defaults.data!.targets, e),
  );
  const hours = current.hours ?? defaults.data.hours;

  return (
    <div className="grid gap-2">
      <p className="text-sm text-muted-foreground">
        Targets for this customer’s service tickets. Untick a row to follow the default
        {canEdit ? ' (set under Admin, SLA)' : ''}.
      </p>
      <TargetsEditor
        name="Customer"
        targets={shown}
        disabled={!canEdit}
        onChange={(targets) => {
          const own = new Map(current.own);
          for (const t of targets) if (own.has(t.priority)) own.set(t.priority, t);
          setDraft({ ...current, own });
        }}
        inherit={{
          overridden: new Set(current.own.keys()),
          onToggle: (priority, on) => {
            const own = new Map(current.own);
            if (on)
              own.set(
                priority,
                shown.find((t) => t.priority === priority)!,
              );
            else own.delete(priority);
            setDraft({ ...current, own });
          },
        }}
      />
      <div className="grid gap-2">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={current.hours !== null}
            disabled={!canEdit}
            aria-label="This customer has its own business hours"
            onChange={(e) =>
              setDraft({
                ...current,
                hours: e.target.checked ? structuredClone(defaults.data!.hours) : null,
              })
            }
          />
          Own business hours
        </label>
        <HoursEditor
          name="Customer hours"
          value={hours}
          disabled={!canEdit || current.hours === null}
          onChange={(h) => setDraft({ ...current, hours: h })}
        />
      </div>
      <FormError error={save.error} />
    </div>
  );
}

const defaultFor = (defaults: SlaTarget[], e: SlaTarget) =>
  defaults.find((d) => d.priority === e.priority) ?? e;
