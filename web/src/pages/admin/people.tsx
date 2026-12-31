import { reconnectRealtime } from '@/lib/realtime';
import type { AccessSummary, AuthUser, DesktopDeviceView, PersonView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { IdentityConfirm } from './identity-confirm';
import { ExportData } from '@/components/export-data';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import {
  Badge,
  nodePaths,
  ROLE_LABELS,
  send,
  STATUS_LABELS,
  useAdminChange,
  usePeople,
  useTree,
} from './shared';
import { treeData } from './tree-data';

/**
 * Everyone in the organisation, with invitations. Super admins see and manage everyone;
 * managers see the people they can lock or disable (those who work only in their branch).
 * Disabled accounts sit in their own list below.
 */
export function PeopleTab({ me, access }: { me: AuthUser; access: AccessSummary }) {
  const people = usePeople('people');
  const tree = useTree();
  const paths = nodePaths(tree.data ?? []);
  const [showDisabled, setShowDisabled] = useState(false);

  if (people.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (people.isError) return <FormError error={people.error} />;

  const visible = access.globalAdmin ? people.data : people.data.filter((p) => p.canLock);
  const current = visible.filter((p) => p.status !== 'disabled');
  const disabled = visible.filter((p) => p.status === 'disabled');
  const row = (person: PersonView) => (
    <PersonRow
      key={person.id}
      person={person}
      me={me}
      paths={paths}
      globalAdmin={access.globalAdmin}
    />
  );

  return (
    <div className="grid gap-4">
      {access.globalAdmin && <InviteForm />}
      {current.length > 0 ? (
        <ul className="grid divide-y rounded-md border" aria-label="People">
          {current.map(row)}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">There is nobody here for you to manage.</p>
      )}
      {disabled.length > 0 && (
        <section className="grid gap-2" aria-label="Disabled accounts">
          <button
            type="button"
            className="justify-self-start text-sm font-medium hover:underline"
            aria-expanded={showDisabled}
            onClick={() => setShowDisabled((v) => !v)}
          >
            {showDisabled ? '▾' : '▸'} Disabled accounts ({disabled.length})
          </button>
          {showDisabled && (
            <ul className="grid divide-y rounded-md border opacity-80">{disabled.map(row)}</ul>
          )}
        </section>
      )}
    </div>
  );
}

function InviteForm() {
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const invite = useAdminChange(() => send('POST', '/people', { email, displayName }));

  function submit(event: FormEvent) {
    event.preventDefault();
    invite.mutate(undefined, {
      onSuccess: () => {
        setSentTo(email);
        setDisplayName('');
        setEmail('');
      },
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-2 rounded-md border p-2.5" noValidate>
      <h2 className="font-medium">Invite someone</h2>
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div className="grid gap-2">
          <Label htmlFor="invite-name">Name</Label>
          <Input
            id="invite-name"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="invite-email">Email address</Label>
          <Input
            id="invite-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={invite.isPending || !displayName.trim() || !email.trim()}>
          {invite.isPending ? 'Sending…' : 'Send invitation'}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        They get an email from the support mailbox with a link to choose a password, valid for 7
        days. People in your Microsoft 365 organisation can also just sign in with Microsoft.
      </p>
      <FormError error={invite.error} />
      {sentTo && !invite.error && (
        <p role="status" className="text-sm">
          Invitation sent to {sentTo}.
        </p>
      )}
    </form>
  );
}

function PersonRow({
  person,
  me,
  paths,
  globalAdmin,
}: {
  person: PersonView;
  me: AuthUser;
  paths: Map<string, string>;
  globalAdmin: boolean;
}) {
  const isMe = person.id === me.id;
  const [managing, setManaging] = useState(false);
  const resend = useAdminChange(() => send('POST', `/people/${person.id}/invite`));
  const canManage = !isMe && (globalAdmin || person.canLock);

  return (
    <li className="grid gap-2 p-2 sm:grid-cols-[1fr_auto] sm:items-center">
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{person.displayName}</span>
          {isMe && <span className="text-xs text-muted-foreground">(you)</span>}
          {person.status !== 'active' && (
            <Badge className={person.status === 'locked' ? 'border-amber-500 text-amber-600' : ''}>
              {STATUS_LABELS[person.status]}
            </Badge>
          )}
          {person.globalAdmin && <Badge className="border-primary text-primary">Super admin</Badge>}
          {person.cLevel && <Badge>C-level</Badge>}
        </div>
        <span className="text-sm text-muted-foreground">{person.email}</span>
        {(person.roles.length > 0 || person.memberOf.length > 0) && (
          <span className="text-xs text-muted-foreground">
            {[
              ...person.roles.map((r) => `${ROLE_LABELS[r.role]}, ${paths.get(r.nodeId) ?? '?'}`),
              ...person.memberOf.map((id) => `Member, ${paths.get(id) ?? '?'}`),
            ].join(' · ')}
          </span>
        )}
        <FormError error={resend.error} />
      </div>
      <div className="flex flex-wrap gap-2">
        {globalAdmin && person.status === 'invited' && (
          <Button variant="outline" onClick={() => resend.mutate()} disabled={resend.isPending}>
            {resend.isSuccess ? 'Sent' : 'Resend invitation'}
          </Button>
        )}
        {canManage && (
          <Button
            variant="outline"
            aria-label={`Manage ${person.displayName}`}
            onClick={() => setManaging(true)}
          >
            Manage…
          </Button>
        )}
      </div>
      {managing && (
        <ManageDialog
          person={person}
          globalAdmin={globalAdmin}
          onClose={() => setManaging(false)}
        />
      )}
    </li>
  );
}

/** The person's paired desktop apps, which can be unpaired (a lost or replaced computer). */
function Computers({ personId }: { personId: string }) {
  const key = ['admin', 'computers', personId];
  const computers = useQuery({
    queryKey: key,
    queryFn: () => api<DesktopDeviceView[]>(`/admin/people/${personId}/computers`),
  });
  const unpair = useAdminChange((id: string) =>
    send('DELETE', `/people/${personId}/computers/${id}`),
  );
  if (!computers.data?.length) return <FormError error={computers.error} />;
  return (
    <div className="grid gap-2 border-t pt-2.5">
      <h3 className="text-sm font-medium">Paired computers</h3>
      <ul className="grid gap-1">
        {computers.data.map((d) => (
          <li key={d.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
            <span className="flex-1">
              <span className="font-medium">{d.name}</span>{' '}
              <span className="text-muted-foreground">
                {d.online
                  ? '· running now'
                  : d.lastSeenAt
                    ? `· last seen ${new Date(d.lastSeenAt).toLocaleString()}`
                    : '· not seen yet'}
              </span>
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={unpair.isPending}
              onClick={() => unpair.mutate(d.id)}
            >
              Unpair
            </Button>
          </li>
        ))}
      </ul>
      <FormError error={unpair.error} />
    </div>
  );
}

/** Everything that can be done to one account, in a dialog. */
function ManageDialog({
  person,
  globalAdmin,
  onClose,
}: {
  person: PersonView;
  globalAdmin: boolean;
  onClose: () => void;
}) {
  const [displayName, setDisplayName] = useState(person.displayName);
  const [email, setEmail] = useState(person.email);
  const [done, setDone] = useState<string | null>(null);
  const after = (message: string) => () => setDone(message);
  const edit = useAdminChange(() => send('PATCH', `/people/${person.id}`, { displayName, email }));
  const status = useAdminChange((next: 'active' | 'locked' | 'disabled') =>
    send('POST', `/people/${person.id}/status`, { status: next }),
  );
  const reset = useAdminChange(() => send('POST', `/people/${person.id}/password-reset`));
  const mfa = useAdminChange(() => send('POST', `/people/${person.id}/reset-mfa`));
  // Taking over a super admin's sign-in needs the same confirmation as making one.
  const [takeover, setTakeover] = useState<{
    kind: 'email' | 'reset' | 'mfa';
    label: string;
    done: string;
  } | null>(null);
  const takeoverRun = useAdminChange((password: string) =>
    takeover?.kind === 'email'
      ? send('PATCH', `/people/${person.id}`, { displayName, email, password })
      : takeover?.kind === 'reset'
        ? send('POST', `/people/${person.id}/password-reset`, { password })
        : send('POST', `/people/${person.id}/reset-mfa`, { password }),
  );
  const [askAdmin, setAskAdmin] = useState(false);
  const admin = useAdminChange((input: { value: boolean; password: string }) =>
    send('POST', `/people/${person.id}/global-admin`, {
      globalAdmin: input.value,
      password: input.password,
    }),
  );
  const remove = useAdminChange(() => send('DELETE', `/people/${person.id}`));
  const queryClient = useQueryClient();
  const viewAs = useMutation({
    mutationFn: () =>
      api<void>('/view-as', { method: 'POST', body: JSON.stringify({ userId: person.id }) }),
    onSuccess: async () => {
      reconnectRealtime();
      navigate('/');
      await queryClient.invalidateQueries();
    },
  });
  const error =
    edit.error ??
    status.error ??
    reset.error ??
    mfa.error ??
    admin.error ??
    remove.error ??
    viewAs.error;
  const changed = displayName.trim() !== person.displayName || email.trim() !== person.email;
  const signedUp = person.status !== 'invited';

  function save(event: FormEvent) {
    event.preventDefault();
    if (person.globalAdmin && email.trim() !== person.email) {
      setTakeover({ kind: 'email', label: 'Change email address', done: 'Saved.' });
      return;
    }
    edit.mutate(undefined, { onSuccess: after('Saved.') });
  }

  return (
    <Dialog title={person.displayName} onClose={onClose}>
      {globalAdmin && (
        <form onSubmit={save} className="grid gap-2" noValidate>
          <div className="grid gap-2">
            <Label htmlFor="manage-name">Name</Label>
            <Input
              id="manage-name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="manage-email">Email address</Label>
            <Input
              id="manage-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            variant="save"
            className="justify-self-start"
            disabled={!changed || edit.isPending || !displayName.trim() || !email.trim()}
          >
            {edit.isPending ? 'Saving…' : 'Save changes'}
          </Button>
        </form>
      )}

      {globalAdmin && person.globalAdmin && person.signsInBothWays && (
        <p
          role="note"
          className="rounded-md border border-amber-500/60 p-2 text-xs text-muted-foreground"
        >
          This super admin has a local password and also signs in with Microsoft. Consider keeping a
          separate local emergency account on a different email address, and using Microsoft for
          daily sign-in.
        </p>
      )}

      {globalAdmin && person.status === 'active' && (
        <div className="grid gap-2 border-t pt-2.5">
          <h3 className="text-sm font-medium">Sign-in</h3>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={reset.isPending}
              onClick={() =>
                person.globalAdmin
                  ? setTakeover({
                      kind: 'reset',
                      label: 'Send password reset',
                      done: 'Password reset sent.',
                    })
                  : reset.mutate(undefined, { onSuccess: after('Password reset sent.') })
              }
            >
              Send password reset
            </Button>
            <Button
              variant="outline"
              disabled={mfa.isPending}
              onClick={() =>
                person.globalAdmin
                  ? setTakeover({
                      kind: 'mfa',
                      label: 'Reset MFA',
                      done: 'Authenticator reset. They set it up again at next sign-in.',
                    })
                  : mfa.mutate(undefined, {
                      onSuccess: after(
                        'Authenticator reset. They set it up again at next sign-in.',
                      ),
                    })
              }
            >
              Reset MFA
            </Button>
          </div>
        </div>
      )}

      {person.canLock && signedUp && (
        <div className="grid gap-2 border-t pt-2.5">
          <h3 className="text-sm font-medium">Access</h3>
          <p className="text-xs text-muted-foreground">
            Locking or disabling signs them out everywhere and stops them signing in. Locked people
            stay in the list; disabled people move to Disabled accounts. Both can be brought back.
          </p>
          <div className="flex flex-wrap gap-2">
            {person.status === 'active' && (
              <>
                <Button
                  variant="outline"
                  disabled={status.isPending}
                  onClick={() => status.mutate('locked', { onSuccess: after('Locked.') })}
                >
                  Lock
                </Button>
                <Button
                  variant="outline"
                  disabled={status.isPending}
                  onClick={() => status.mutate('disabled', { onSuccess: after('Disabled.') })}
                >
                  Disable
                </Button>
              </>
            )}
            {person.status === 'locked' && (
              <>
                <Button
                  variant="outline"
                  disabled={status.isPending}
                  onClick={() => status.mutate('active', { onSuccess: after('Unlocked.') })}
                >
                  Unlock
                </Button>
                <Button
                  variant="outline"
                  disabled={status.isPending}
                  onClick={() => status.mutate('disabled', { onSuccess: after('Disabled.') })}
                >
                  Disable
                </Button>
              </>
            )}
            {person.status === 'disabled' && (
              <Button
                variant="outline"
                disabled={status.isPending}
                onClick={() => status.mutate('active', { onSuccess: after('Enabled.') })}
              >
                Enable
              </Button>
            )}
          </div>
        </div>
      )}

      {person.canLock && signedUp && <Computers personId={person.id} />}

      {globalAdmin && signedUp && <MoveSection person={person} onMoved={after('Moved.')} />}

      {globalAdmin && (
        <div className="grid gap-2 border-t pt-2.5">
          <h3 className="text-sm font-medium">Admin</h3>
          <div className="flex flex-wrap gap-2">
            {person.status === 'active' && (
              <Button variant="outline" disabled={viewAs.isPending} onClick={() => viewAs.mutate()}>
                View as
              </Button>
            )}
            <Button variant="outline" onClick={() => setAskAdmin(true)}>
              {person.globalAdmin ? 'Remove super admin' : 'Make super admin'}
            </Button>
          </div>
        </div>
      )}

      {globalAdmin && (
        <div className="grid gap-2 border-t pt-2.5">
          <h3 className="text-sm font-medium">Personal data</h3>
          <p className="text-xs text-muted-foreground">
            Everything held about them, as a ZIP you can send to them.
          </p>
          <ExportData path={`people/${person.id}`} />
        </div>
      )}

      {globalAdmin && (
        <div className="grid gap-2 border-t pt-2.5">
          <h3 className="text-sm font-medium text-destructive">Delete account</h3>
          <p className="text-xs text-muted-foreground">
            Erases their email, password, authenticator, teams and roles for good. Their past
            tickets, notes and time stay, shown as “Former staff member”, and open tickets go back
            to their team unassigned. This can’t be undone; if they return, invite them again as a
            new person.
          </p>
          <ConfirmDeleteButton
            pending={remove.isPending}
            onConfirm={() => remove.mutate(undefined, { onSuccess: onClose })}
          />
        </div>
      )}

      {done && !error && (
        <p role="status" className="text-sm">
          {done}
        </p>
      )}
      <FormError error={error} />
      {askAdmin && (
        <IdentityConfirm
          title={person.globalAdmin ? 'Remove super admin?' : 'Make a super admin?'}
          confirmLabel={person.globalAdmin ? 'Remove super admin' : 'Make super admin'}
          pending={admin.isPending}
          error={admin.error}
          onClose={() => {
            admin.reset();
            setAskAdmin(false);
          }}
          onConfirm={(password) =>
            admin.mutate(
              { value: !person.globalAdmin, password },
              {
                onSuccess: () => {
                  setAskAdmin(false);
                  after(person.globalAdmin ? 'Super admin removed.' : 'Made a super admin.')();
                },
              },
            )
          }
        >
          <p>
            <b>{person.displayName}</b>{' '}
            {person.globalAdmin
              ? 'will lose control of every organisation setting, including updates.'
              : 'will be able to change every organisation setting, run software updates, and make or remove other super admins.'}
          </p>
        </IdentityConfirm>
      )}
      {takeover && (
        <IdentityConfirm
          title="Confirm it is you"
          confirmLabel={takeover.label}
          pending={takeoverRun.isPending}
          error={takeoverRun.error}
          onClose={() => {
            takeoverRun.reset();
            setTakeover(null);
          }}
          onConfirm={(password) =>
            takeoverRun.mutate(password, {
              onSuccess: () => {
                setTakeover(null);
                after(takeover.done)();
              },
            })
          }
        >
          <p>
            <b>{person.displayName}</b> is a super admin. Changing how they sign in is the same as
            becoming one, so it needs your own confirmation.
          </p>
        </IdentityConfirm>
      )}
    </Dialog>
  );
}

const CONFIRM_SECONDS = 5;

/**
 * A delete button that asks twice: the first click turns it red and locks it
 * for five seconds, then a second click deletes. It goes back to normal if left alone.
 */
export function ConfirmDeleteButton({
  pending,
  onConfirm,
}: {
  pending: boolean;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!armed) return;
    if (left > 0) {
      const timer = setTimeout(() => setLeft((n) => n - 1), 1000);
      return () => clearTimeout(timer);
    }
    // Ready to confirm; stand down if not clicked within 15 seconds.
    const timer = setTimeout(() => setArmed(false), 15_000);
    return () => clearTimeout(timer);
  }, [armed, left]);

  if (!armed) {
    return (
      <Button
        variant="outline"
        className="justify-self-start border-destructive text-destructive hover:bg-destructive/10 hover:text-destructive"
        onClick={() => {
          setArmed(true);
          setLeft(CONFIRM_SECONDS);
        }}
      >
        Delete account
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        className="bg-destructive text-white hover:bg-destructive/90"
        disabled={left > 0 || pending}
        onClick={onConfirm}
      >
        {pending ? 'Deleting…' : left > 0 ? `Are you sure? (${left})` : 'Yes, delete for good'}
      </Button>
      <Button variant="ghost" onClick={() => setArmed(false)}>
        Cancel
      </Button>
    </div>
  );
}

/**
 * Moves someone to a team in another department: they
 * leave their teams and roles in the department they're in now, and join the new team. Kept
 * here, behind a confirmation, so it isn't done by accident from the team lists.
 */
export function MoveSection({ person, onMoved }: { person: PersonView; onMoved: () => void }) {
  const tree = useTree();
  const [target, setTarget] = useState('');
  const [confirming, setConfirming] = useState(false);
  const nodes = tree.data ?? [];
  const data = treeData(nodes, [person]);
  const name = (id: string) => nodes.find((n) => n.id === id)?.name ?? 'a removed team';
  const places = data.placements(person);
  const teams = nodes
    .filter((n) => n.kind !== 'division' && !person.memberOf.includes(n.id))
    .map((n) => ({ node: n, department: data.departmentOf(n.id) }))
    .sort(
      (a, b) =>
        (a.department?.name ?? '').localeCompare(b.department?.name ?? '') ||
        Number(a.node.kind === 'team') - Number(b.node.kind === 'team') ||
        a.node.name.localeCompare(b.node.name),
    );
  const chosen = teams.find((t) => t.node.id === target);
  // Moving takes them out of their team, and out of any role that doesn't sit on, above or
  // below the new one.
  const leaving = target
    ? [
        ...places.filter((p) => p.role === null),
        ...data.outside(person, target).filter((p) => p.role !== null),
      ]
    : [];
  const move = useAdminChange(async () => {
    if (person.cLevel) await send('POST', `/people/${person.id}/c-level`, { cLevel: false });
    await Promise.all(
      leaving.map((p) =>
        p.role
          ? send('DELETE', `/tree/${p.nodeId}/roles/${p.role}/${person.id}`)
          : send('DELETE', `/tree/${p.nodeId}/members/${person.id}`),
      ),
    );
    await send('POST', `/tree/${target}/members`, { userId: person.id });
  });
  const describe = (list: typeof places) => [
    ...(person.cLevel ? ['C-level'] : []),
    ...list.map((p) => (p.role ? `${ROLE_LABELS[p.role]} of ${name(p.nodeId)}` : name(p.nodeId))),
  ];
  const now = describe(places);

  return (
    <div className="grid gap-2 border-t pt-2.5">
      <h3 className="text-sm font-medium">Move to another team</h3>
      <p className="text-xs text-muted-foreground">
        {now.length > 0 ? `Now in: ${now.join(', ')}.` : 'Not in any team yet.'} Someone is a member
        of one team or department at a time.
      </p>
      {confirming && chosen ? (
        <div className="grid gap-2 rounded-md border p-2">
          <p className="text-sm">
            Move {person.displayName} to {chosen.node.name}
            {chosen.department && chosen.department.id !== chosen.node.id
              ? ` in ${chosen.department.name}`
              : ''}
            ?{' '}
            {leaving.length > 0 || person.cLevel
              ? `They’ll be taken out of: ${describe(leaving).join(', ')}.`
              : ''}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={move.isPending}
              onClick={() =>
                move.mutate(undefined, {
                  onSuccess: () => {
                    setConfirming(false);
                    setTarget('');
                    onMoved();
                  },
                })
              }
            >
              Move them
            </Button>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Keep them where they are
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <Select
            aria-label="Move to team"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className="min-w-0 flex-1"
          >
            <option value="">Choose a team…</option>
            {teams.map((t) => (
              <option key={t.node.id} value={t.node.id}>
                {t.department && t.department.id !== t.node.id
                  ? `${t.department.name} · ${t.node.name}`
                  : t.node.name}
              </option>
            ))}
          </Select>
          <Button variant="outline" disabled={!target} onClick={() => setConfirming(true)}>
            Move…
          </Button>
        </div>
      )}
      <FormError error={move.error} />
    </div>
  );
}
