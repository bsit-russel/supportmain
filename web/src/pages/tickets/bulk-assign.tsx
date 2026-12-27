import type { AgentOption, BulkAssignResult, TreeNodeView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { can, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { teamLabels } from '@/lib/tickets';
import { referenceLabel } from '@/lib/reference';

const POOL = 'pool';

/** Runs a bulk assign and keeps the result so the person can see what was skipped. */
export function useBulkAssign() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      tickets: string[];
      teamNodeId?: string | null;
      assigneeUserId?: string | null;
    }) =>
      api<BulkAssignResult>('/tickets-bulk/assign', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tickets'] }),
  });
}

/** What happened, in plain words, with the tickets that were skipped and why. */
export function BulkResult({ result, onClose }: { result: BulkAssignResult; onClose: () => void }) {
  return (
    <div className="grid gap-2" role="status">
      <p className="text-sm">
        <strong>{result.changed}</strong> ticket{result.changed === 1 ? '' : 's'} changed
        {result.skipped.length > 0 && <>, {result.skipped.length} skipped</>}.
      </p>
      {result.skipped.length > 0 && (
        <ul className="grid gap-1 rounded-md border p-2 text-sm">
          {result.skipped.map((s) => (
            <li key={s.reference}>
              <span className="font-mono text-xs">{referenceLabel(s.reference)}</span>{' '}
              <span className="text-muted-foreground">{s.reason}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <Button onClick={onClose}>Done</Button>
      </div>
    </div>
  );
}

/** Choose a team and person to give the selected tickets to. */
export function BulkAssignDialog({
  tickets,
  onClose,
  onDone,
}: {
  tickets: string[];
  onClose: () => void;
  /** Called once the result has been shown and closed. */
  onDone: () => void;
}) {
  const access = useAccess();
  const tree = useQuery({ queryKey: ['tree'], queryFn: () => api<TreeNodeView[]>('/tree') });
  const labels = teamLabels(tree.data ?? []);
  const teams = (tree.data ?? [])
    .filter((n) => can(access.data, 'tickets.assign', n.id))
    .map((n) => ({ id: n.id, label: labels.get(n.id)! }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const [team, setTeam] = useState('');
  const [agent, setAgent] = useState('');
  const agents = useQuery({
    queryKey: ['team-agents', team],
    queryFn: () => api<AgentOption[]>(`/teams/${team}/agents`),
    enabled: team !== '' && team !== POOL,
  });
  const assign = useBulkAssign();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!team) return;
    assign.mutate({
      tickets,
      teamNodeId: team === POOL ? null : team,
      ...(team === POOL ? { assigneeUserId: null } : agent ? { assigneeUserId: agent } : {}),
    });
  };
  const close = () => {
    onClose();
    if (assign.data) onDone();
  };

  return (
    <Dialog
      title={`Assign ${tickets.length} ticket${tickets.length === 1 ? '' : 's'}`}
      onClose={close}
    >
      {assign.data ? (
        <BulkResult result={assign.data} onClose={close} />
      ) : (
        <form className="grid gap-2" onSubmit={submit}>
          <div className="grid gap-1">
            <Label htmlFor="bulk-team">Team</Label>
            <Select
              id="bulk-team"
              value={team}
              onChange={(e) => {
                setTeam(e.target.value);
                setAgent('');
              }}
            >
              <option value="">Choose a team…</option>
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
              <option value={POOL}>No team: the Unassigned pool</option>
            </Select>
          </div>
          {team !== '' && team !== POOL && (
            <div className="grid gap-1">
              <Label htmlFor="bulk-agent">Person</Label>
              <Select
                id="bulk-agent"
                value={agent}
                disabled={agents.isPending}
                onChange={(e) => setAgent(e.target.value)}
              >
                <option value="">Nobody yet: anyone in the team</option>
                {(agents.data ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.displayName}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            Tickets you can’t change are skipped, and you’ll see which.
          </p>
          <FormError error={assign.error ?? agents.error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={!team || assign.isPending}>
              {assign.isPending ? 'Assigning…' : 'Assign'}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
