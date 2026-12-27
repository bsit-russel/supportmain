import type { AssignablePerson } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { PersonPicker } from '@/components/person-picker';
import { Label } from '@/components/ui/label';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';

const TEAM = 'team:';

/**
 * The people whose name may be typed to assign a ticket: coordinators and managers (and
 * above) may; everyone else picks from their team's list.
 */
export function useAssignablePeople(): AssignablePerson[] {
  const access = useAccess();
  const byName =
    access.data?.coordinator === true ||
    access.data?.globalAdmin === true ||
    access.data?.cLevel === true ||
    canAnywhere(access.data, 'people.manage');
  const people = useQuery({
    queryKey: ['assignable-people'],
    queryFn: () => api<AssignablePerson[]>('/assignable-people'),
    enabled: byName,
    staleTime: 60_000,
  });
  return people.data ?? [];
}

/** One box that finds a person or a team by name. */
export function FindAssignee({
  people,
  teams,
  labels,
  onPerson,
  onTeam,
}: {
  people: AssignablePerson[];
  teams: { id: string; label: string }[];
  labels: Map<string, string>;
  onPerson: (person: AssignablePerson) => void;
  onTeam: (teamId: string) => void;
}) {
  return (
    <div className="grid gap-1">
      <Label>Find a person or team</Label>
      <PersonPicker
        label="Find a person or team"
        placeholder="Type a name…"
        value={null}
        people={[
          ...people.map((p) => ({
            id: p.id,
            displayName: p.displayName,
            detail: p.teamId ? labels.get(p.teamId) : p.title,
          })),
          ...teams.map((t) => ({ id: TEAM + t.id, displayName: t.label, detail: 'Team' })),
        ]}
        onPick={(picked) => {
          if (picked.id.startsWith(TEAM)) return onTeam(picked.id.slice(TEAM.length));
          const person = people.find((p) => p.id === picked.id);
          if (person) onPerson(person);
        }}
      />
    </div>
  );
}
