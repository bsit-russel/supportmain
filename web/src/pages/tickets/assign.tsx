import type { AgentOption, AssignablePerson, TicketView, TreeNodeView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { can, canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { teamLabels } from '@/lib/tickets';
import { scheduleFrom, scheduleToSend } from '@/lib/schedule';
import { FindAssignee, useAssignablePeople } from './find-assignee';
import { BookingExtras, ScheduleFields } from './upcoming';

/** The value of the team choice for the coordinators' Unassigned pool. */
const POOL = 'pool';

/** Whether the signed-in person may hand out tickets in this team (null: the pool). */
export function useCanAssign(teamId: string | null): boolean {
  const access = useAccess();
  return teamId === null
    ? canAnywhere(access.data, 'tickets.assign')
    : can(access.data, 'tickets.assign', teamId);
}

/**
 * Gives a ticket to a team and, optionally, one of its people. The teams offered are the
 * ones the person can assign in; the people are those who work the chosen team.
 */
export function AssignForm({ ticket, onDone }: { ticket: TicketView; onDone: () => void }) {
  const queryClient = useQueryClient();
  const access = useAccess();
  const tree = useQuery({ queryKey: ['tree'], queryFn: () => api<TreeNodeView[]>('/tree') });
  const labels = teamLabels(tree.data ?? []);
  const teams = (tree.data ?? [])
    .filter((n) => can(access.data, 'tickets.assign', n.id))
    .map((n) => ({ id: n.id, label: labels.get(n.id)! }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const people = useAssignablePeople();
  const [team, setTeam] = useState(ticket.team?.id ?? POOL);
  const [picked, setPicked] = useState<AssignablePerson | null>(null);
  const [agent, setAgent] = useState(ticket.assignee?.id ?? '');
  const [booking, setBooking] = useState(() =>
    scheduleFrom(ticket.scheduledStart, ticket.scheduledEnd),
  );
  const [onSite, setOnSite] = useState(ticket.scheduleOnSite);
  const [remind, setRemind] = useState<number | null>(
    ticket.scheduledStart ? ticket.scheduleRemindMinutes : 15,
  );
  const timed = scheduleToSend(booking);
  const schedule = timed
    ? { ...timed, onSite: onSite && ticket.site !== null, remindMinutes: remind }
    : timed;
  // Someone with no team of their own here (C-level, say) can be given a ticket of any team,
  // or of none, whether they were just picked or already hold the ticket.
  const chosen = picked?.id === agent ? picked : (people.find((p) => p.id === agent) ?? null);
  const holder = ticket.assignee?.id === agent ? ticket.assignee : null;
  const senior = chosen !== null && !chosen.teamId;
  // A teamless ticket's holder stays on it unless removed, even if this person can't look
  // them up.
  const loose = team === POOL && agent !== '' && (senior || (!ticket.team && holder !== null));
  const chooseTeam = (id: string) => {
    setTeam(id);
    if (senior) return;
    setAgent('');
    setPicked(null);
  };
  const agents = useQuery({
    queryKey: ['team-agents', team],
    queryFn: () => api<AgentOption[]>(`/teams/${team}/agents`),
    enabled: team !== POOL,
  });

  const save = useMutation({
    mutationFn: () =>
      api<TicketView>(`/tickets/${ticket.reference}/assign`, {
        method: 'POST',
        body: JSON.stringify({
          teamNodeId: team === POOL ? null : team,
          assigneeUserId: (team === POOL && !loose) || !agent ? null : agent,
          // A booking is for a person; without one it is cleared.
          schedule: (team === POOL && !loose) || !agent ? null : schedule,
        }),
      }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(['tickets', ticket.reference], updated);
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      onDone();
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };

  return (
    <form onSubmit={submit} className="grid gap-2 rounded-md border p-2">
      <FindAssignee
        people={people}
        teams={teams}
        labels={labels}
        onTeam={chooseTeam}
        onPerson={(person) => {
          // Anyone picked brings their place on the organogram (team, department or division).
          if (person.teamId) setTeam(person.teamId);
          setAgent(person.id);
          setPicked(person);
        }}
      />
      <div className="grid gap-1">
        <Label htmlFor="assign-team">Team</Label>
        <Select id="assign-team" value={team} onChange={(e) => chooseTeam(e.target.value)}>
          {ticket.team && !teams.some((t) => t.id === ticket.team!.id) && (
            <option value={ticket.team.id}>{labels.get(ticket.team.id) ?? ticket.team.name}</option>
          )}
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
          <option value={POOL}>No team: the Unassigned pool</option>
        </Select>
      </div>
      {loose && (
        <p className="flex items-center gap-2 text-sm">
          To {(chosen ?? holder)!.displayName}, with no team.
          <Button type="button" variant="ghost" size="sm" onClick={() => setAgent('')}>
            Remove
          </Button>
        </p>
      )}
      {team !== POOL && (
        <div className="grid gap-1">
          <Label htmlFor="assign-agent">Person</Label>
          <Select
            id="assign-agent"
            value={agent}
            disabled={agents.isPending}
            onChange={(e) => setAgent(e.target.value)}
          >
            <option value="">Nobody yet: anyone in the team</option>
            {(chosen ?? holder) && !(agents.data ?? []).some((a) => a.id === agent) && (
              <option value={agent}>
                {(chosen ?? holder)!.displayName}
                {chosen?.title ? ` (${chosen.title})` : ''}
              </option>
            )}
            {(agents.data ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.displayName}
              </option>
            ))}
          </Select>
        </div>
      )}
      {(team !== POOL || loose) && agent && (
        <ScheduleFields value={booking} onChange={setBooking} />
      )}
      {(team !== POOL || loose) && agent && timed && (
        <BookingExtras
          siteName={ticket.site?.name ?? null}
          onSite={onSite}
          onOnSite={setOnSite}
          remind={remind}
          onRemind={setRemind}
        />
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={save.isPending || schedule === undefined}>
          {save.isPending ? 'Saving…' : 'Assign'}
        </Button>
      </div>
      <FormError error={save.error ?? agents.error} />
    </form>
  );
}

/**
 * Hands the ticket back to its team with a note: it comes off the person working on it, so
 * the team lead or coordinator can reassign it, or another agent can take it.
 */
export function EscalateForm({ ticket, onDone }: { ticket: TicketView; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const escalate = useMutation({
    mutationFn: () =>
      api<TicketView>(`/tickets/${ticket.reference}/escalate`, {
        method: 'POST',
        body: JSON.stringify({ note }),
      }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(['tickets', ticket.reference], updated);
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      onDone();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    escalate.mutate();
  };
  return (
    <form onSubmit={submit} className="grid gap-2 rounded-md border p-2">
      <Label htmlFor="escalate-note">Why is it being escalated?</Label>
      <textarea
        id="escalate-note"
        required
        rows={3}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="For example: needs a network engineer on site."
        className="w-full rounded-md border border-input bg-background px-2 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
      />
      <p className="text-xs text-muted-foreground">
        It’s saved as an internal note, and the ticket goes back to{' '}
        {ticket.team ? ticket.team.name : 'the Unassigned pool'} for reassigning.
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={escalate.isPending || !note.trim()}>
          {escalate.isPending ? 'Escalating…' : 'Escalate'}
        </Button>
      </div>
      <FormError error={escalate.error} />
    </form>
  );
}

/** The person working on a ticket books (or moves, or clears) their own time on it. */
export function ScheduleForm({ ticket, onDone }: { ticket: TicketView; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [booking, setBooking] = useState(() =>
    scheduleFrom(ticket.scheduledStart, ticket.scheduledEnd),
  );
  const [onSite, setOnSite] = useState(ticket.scheduleOnSite);
  const [remind, setRemind] = useState<number | null>(
    ticket.scheduledStart ? ticket.scheduleRemindMinutes : 15,
  );
  const timed = scheduleToSend(booking);
  const schedule = timed
    ? { ...timed, onSite: onSite && ticket.site !== null, remindMinutes: remind }
    : timed;
  const save = useMutation({
    mutationFn: () =>
      api<TicketView>(`/tickets/${ticket.reference}/assign`, {
        method: 'POST',
        body: JSON.stringify({ schedule }),
      }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(['tickets', ticket.reference], updated);
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      onDone();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <form onSubmit={submit} className="grid gap-2 rounded-md border p-2">
      <ScheduleFields value={booking} onChange={setBooking} />
      {timed && (
        <BookingExtras
          siteName={ticket.site?.name ?? null}
          onSite={onSite}
          onOnSite={setOnSite}
          remind={remind}
          onRemind={setRemind}
        />
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="save" disabled={save.isPending || schedule === undefined}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
      <FormError error={save.error} />
    </form>
  );
}
