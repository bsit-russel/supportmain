import { CannedResponses } from '@/pages/canned/page';
import type { MeResponse, SessionView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { describeDevice, timeAgo } from '@/lib/devices';

const dateTime = new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });

/** The signed-in person's own account: for now, where they are signed in. */
export function AccountPage({ me }: { me: MeResponse }) {
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api<SessionView[]>('/sessions'),
  });
  const reload = () => queryClient.invalidateQueries({ queryKey: ['sessions'] });
  const signOut = useMutation({
    mutationFn: (id: string) => api<void>(`/sessions/${id}/sign-out`, { method: 'POST' }),
    onSuccess: reload,
  });
  const signOutOthers = useMutation({
    mutationFn: () => api<void>('/sessions/sign-out-others', { method: 'POST' }),
    onSuccess: reload,
  });
  const others = sessions.data?.filter((s) => !s.current) ?? [];

  return (
    <div className="mx-auto grid w-full max-w-3xl gap-4 p-2.5 sm:p-4">
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold">Your account</h1>
        <p className="text-muted-foreground">
          {me.user.displayName} · {me.user.email}
        </p>
      </div>

      <section className="grid gap-2" aria-label="Your sessions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-medium">Where you’re signed in</h2>
          {others.length > 0 && (
            <Button
              variant="outline"
              disabled={signOutOthers.isPending}
              onClick={() => signOutOthers.mutate()}
            >
              Sign out everywhere else
            </Button>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          If you don’t recognise a device, sign it out and change your password. Sessions also end
          on their own after a while without use.
        </p>
        {sessions.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
        <FormError error={sessions.error ?? signOut.error ?? signOutOthers.error} />
        {sessions.data && (
          <ul className="grid divide-y rounded-md border">
            {sessions.data.map((s) => (
              <li key={s.id} className="grid gap-2 p-2 sm:grid-cols-[1fr_auto] sm:items-center">
                <div className="grid gap-0.5">
                  <span className="font-medium">
                    {describeDevice(s.userAgent)}
                    {s.current && (
                      <span className="ml-2 rounded-full border border-primary px-2 py-0.5 text-xs font-normal text-primary">
                        This device
                      </span>
                    )}
                  </span>
                  <span className="text-sm text-muted-foreground">
                    {s.authMethod === 'microsoft'
                      ? 'Signed in with Microsoft'
                      : 'Signed in with a password'}
                    {s.ipAddress ? ` from ${s.ipAddress}` : ''} on{' '}
                    {dateTime.format(new Date(s.createdAt))}
                  </span>
                  <span className="text-sm text-muted-foreground">
                    Last active {s.current ? 'now' : timeAgo(s.lastSeenAt)}
                  </span>
                </div>
                {!s.current && (
                  <Button
                    variant="outline"
                    disabled={signOut.isPending}
                    onClick={() => signOut.mutate(s.id)}
                    aria-label={`Sign out ${describeDevice(s.userAgent)}`}
                  >
                    Sign out
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="grid gap-2" aria-label="Your canned responses">
        <h2 className="text-lg font-medium">Your canned responses</h2>
        <CannedResponses scope="personal" />
      </section>
    </div>
  );
}
