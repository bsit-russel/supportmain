import type {
  IdleRole,
  IdleTimeoutSettings,
  PresenceSettings,
  TreeSettings,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { usePageSave, PageSave } from '@/components/page-save';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';
import { TicketTypesSettings } from './ticket-types';
import { VisibilitySettingsSection } from './visibility';

const ROLES: { role: IdleRole; label: string }[] = [
  { role: 'global_admin', label: 'Super admins' },
  { role: 'c_level', label: 'C-level' },
  { role: 'executive', label: 'Executives' },
  { role: 'lead', label: 'Managers' },
  { role: 'team_lead', label: 'Team leads' },
  { role: 'coordinator', label: 'Coordinators' },
  { role: 'member', label: 'Team members' },
];

type Draft = Record<IdleRole, string>;

const toDraft = (settings: IdleTimeoutSettings): Draft =>
  Object.fromEntries(
    ROLES.map(({ role }) => [role, settings.roles[role]?.toString() ?? '']),
  ) as Draft;

/** Organisation settings, for super admins. */
export function SettingsTab() {
  return (
    <PageSave>
      <div className="grid items-start gap-2.5 lg:grid-cols-2">
        <IdleTimeouts />
        <div className="grid gap-2.5">
          <CoordinatorTeamSize />
          <LunchLength />
          <TicketTypesSettings />
        </div>
        <VisibilitySettingsSection />
      </div>
    </PageSave>
  );
}

/** How big a team must be before it offers a Coordinators field. */
function CoordinatorTeamSize() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['tree-settings'],
    queryFn: () => api<TreeSettings>('/tree-settings'),
  });
  const [edit, setEdit] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (coordinatorTeamSize: number) =>
      api<TreeSettings>('/admin/tree-settings', {
        method: 'PUT',
        body: JSON.stringify({ coordinatorTeamSize }),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['tree-settings'], saved);
      setEdit(null);
    },
  });
  const value = edit ?? String(settings.data?.coordinatorTeamSize ?? '');
  const number = Number(value);
  const invalid = value === '' || !Number.isInteger(number) || number < 1 || number > 1000;
  const changed = !!settings.data && number !== settings.data.coordinatorTeamSize;
  usePageSave('coordinator-team-size', {
    dirty: changed,
    invalid,
    save: () => save.mutateAsync(number),
    undo: () => setEdit(null),
  });
  if (!settings.data) return null;
  return (
    <section className="grid gap-2.5 rounded-lg border p-2.5">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">Coordinators for teams</h2>
        <p className="text-sm text-muted-foreground">
          Coordinators usually work for a whole department. A team only offers a Coordinators field
          once it has more members than this.
        </p>
      </div>
      <div className="grid gap-2">
        <div className="grid grid-cols-[1fr_8rem] items-center gap-2">
          <Label htmlFor="coordinator-team-size">Members before a team gets coordinators</Label>
          <Input
            id="coordinator-team-size"
            inputMode="numeric"
            value={value}
            onChange={(e) => {
              save.reset();
              setEdit(e.target.value.replace(/\D/g, ''));
            }}
          />
        </div>
        {invalid && <p className="text-sm text-destructive">Use a whole number from 1 to 1,000.</p>}
        <FormError error={save.error} />
      </div>
    </section>
  );
}

/** How long the Lunch status lasts before it ends by itself. */
function LunchLength() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['presence-settings'],
    queryFn: () => api<PresenceSettings>('/presence/settings'),
  });
  const [edit, setEdit] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (lunchMinutes: number) =>
      api<PresenceSettings>('/presence/settings', {
        method: 'PUT',
        body: JSON.stringify({ lunchMinutes }),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['presence-settings'], saved);
      setEdit(null);
    },
  });
  const value = edit ?? String(settings.data?.lunchMinutes ?? '');
  const number = Number(value);
  const invalid = value === '' || !Number.isInteger(number) || number < 5 || number > 240;
  const changed = !!settings.data && number !== settings.data.lunchMinutes;
  usePageSave('lunch-length', {
    dirty: changed,
    invalid,
    save: () => save.mutateAsync(number),
    undo: () => setEdit(null),
  });
  if (!settings.data) return null;
  return (
    <section className="grid gap-2.5 rounded-lg border p-2.5">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">Lunch status</h2>
        <p className="text-sm text-muted-foreground">
          When someone sets their status to Lunch, it ends by itself after this long. Each person
          can use it once a day.
        </p>
      </div>
      <div className="grid grid-cols-[1fr_8rem] items-center gap-2">
        <Label htmlFor="lunch-minutes">Minutes of Lunch</Label>
        <Input
          id="lunch-minutes"
          inputMode="numeric"
          value={value}
          onChange={(e) => {
            save.reset();
            setEdit(e.target.value.replace(/\D/g, ''));
          }}
        />
      </div>
      {invalid && <p className="text-sm text-destructive">Use a whole number from 5 to 240.</p>}
      <FormError error={save.error} />
    </section>
  );
}

/** How long each role can be inactive before being signed out. */
function IdleTimeouts() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['idle-timeouts'],
    queryFn: () => api<IdleTimeoutSettings>('/admin/idle-timeouts'),
  });
  // What's typed, until saved; null shows the saved settings.
  const [edits, setDraft] = useState<Draft | null>(null);
  const save = useMutation({
    mutationFn: (roles: Record<IdleRole, number | null>) =>
      api<IdleTimeoutSettings>('/admin/idle-timeouts', {
        method: 'PUT',
        body: JSON.stringify({ roles }),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['idle-timeouts'], saved);
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const draft = edits ?? (settings.data ? toDraft(settings.data) : null);
  const parsed = Object.fromEntries(
    ROLES.map(({ role }) => [
      role,
      !draft || draft[role].trim() === '' ? null : Number(draft[role]),
    ]),
  ) as Record<IdleRole, number | null>;
  const invalid = Object.values(parsed).some(
    (v) => v !== null && (!Number.isInteger(v) || v < 5 || v > 1440),
  );
  const changed =
    !!settings.data && ROLES.some(({ role }) => parsed[role] !== settings.data.roles[role]);
  usePageSave('idle-timeouts', {
    dirty: changed,
    invalid,
    save: () => save.mutateAsync(parsed),
    undo: () => setDraft(null),
  });
  if (!settings.data || !draft) return null;

  return (
    <section className="grid gap-2.5 rounded-lg border p-2.5">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">Sign out after inactivity</h2>
        <p className="text-sm text-muted-foreground">
          People are signed out after this many minutes without activity. Someone with several roles
          gets the shortest time. Leave a role blank to use the default of{' '}
          {settings.data.defaultMinutes} minutes.
        </p>
      </div>
      <div className="grid gap-2">
        {ROLES.map(({ role, label }) => (
          <div key={role} className="grid grid-cols-[1fr_8rem] items-center gap-2">
            <Label htmlFor={`idle-${role}`}>{label}</Label>
            <Input
              id={`idle-${role}`}
              inputMode="numeric"
              placeholder={`${settings.data.defaultMinutes} (default)`}
              value={draft[role]}
              onChange={(e) => {
                save.reset();
                setDraft({ ...draft, [role]: e.target.value.replace(/\D/g, '') });
              }}
            />
          </div>
        ))}
        {invalid && (
          <p className="text-sm text-destructive">Use a whole number from 5 to 1,440 minutes.</p>
        )}
        <FormError error={save.error} />
      </div>
    </section>
  );
}
