import type { UpdatesView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { TimedConfirm } from '@/components/timed-confirm';
import { Button } from '@/components/ui/button';
import { api, inBackground } from '@/lib/api';

const KEY = ['admin', 'updates'];

const when = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(iso),
      )
    : 'never';

/**
 * Settings, Admin, Updates (super admins only): the installed
 * version, the newest one, what changed, and the Update now button. While an update runs the page
 * follows it and keeps trying when the desk restarts.
 */
export function UpdatesTab() {
  const queryClient = useQueryClient();
  const view = useQuery({
    queryKey: KEY,
    queryFn: () => api<UpdatesView>('/updates'),
    retry: false,
  });
  const running = view.data?.run?.state === 'requested' || view.data?.run?.state === 'running';
  // While updating, ask every 3 seconds (and keep asking through the restart, when the answer
  // is an error). These are background requests, so they don't keep a session awake.
  const waiting = running || (view.isError && sessionStorage.getItem('sm-updating') === '1');
  useEffect(() => {
    if (running) sessionStorage.setItem('sm-updating', '1');
    else if (view.data) sessionStorage.removeItem('sm-updating');
  }, [running, view.data]);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(
      () => void inBackground(() => view.refetch({ cancelRefetch: false })),
      3000,
    );
    return () => clearInterval(timer);
  }, [waiting, view]);

  const [confirming, setConfirming] = useState(false);
  const set = (next: UpdatesView) => queryClient.setQueryData(KEY, next);
  const check = useMutation({
    mutationFn: () => api<UpdatesView>('/updates/check', { method: 'POST' }),
    onSuccess: set,
  });
  const run = useMutation({
    mutationFn: (version: string) =>
      api<UpdatesView>('/updates/run', { method: 'POST', body: JSON.stringify({ version }) }),
    onSuccess: (next) => {
      set(next);
      setConfirming(false);
    },
  });

  if (view.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (view.isError) {
    return waiting ? (
      <p role="status" className="text-sm">
        The desk is restarting to finish the update. This page will carry on by itself.
      </p>
    ) : (
      <FormError error={view.error} />
    );
  }
  const u = view.data;
  const finished = u.run && !running ? u.run : null;

  return (
    <div className="grid max-w-3xl gap-3">
      <div className="grid gap-1 rounded-md border p-3 text-sm">
        <div className="flex flex-wrap justify-between gap-2">
          <span className="text-muted-foreground">Installed version</span>
          <b>{u.currentVersion}</b>
        </div>
        <div className="flex flex-wrap justify-between gap-2">
          <span className="text-muted-foreground">Newest version</span>
          <b>{u.latestVersion ?? 'not known yet'}</b>
        </div>
        <div className="flex flex-wrap justify-between gap-2">
          <span className="text-muted-foreground">Last checked</span>
          <span>
            {u.checkEnabled ? when(u.checkedAt) : 'checking is switched off (UPDATE_CHECK)'}
          </span>
        </div>
      </div>

      {u.checkError && (
        <p role="alert" className="text-sm text-destructive">
          The last check failed: {u.checkError}
        </p>
      )}

      {running && u.run && (
        <div role="status" className="grid gap-1 rounded-md border border-primary p-3 text-sm">
          <b>
            Updating {u.run.fromVersion} to {u.run.toVersion}…
          </b>
          <span>{u.run.step || 'Waiting for the update service'}</span>
          {u.run.message && <span className="text-muted-foreground">{u.run.message}</span>}
          <span className="text-muted-foreground">
            Keep this page open. The desk will be unavailable for a minute or so while it restarts.
          </span>
        </div>
      )}

      {finished && (
        <div
          role={finished.state === 'failed' ? 'alert' : 'status'}
          className={`grid gap-1 rounded-md border p-3 text-sm ${finished.state === 'failed' ? 'border-destructive' : ''}`}
        >
          <b>
            {finished.state === 'succeeded'
              ? `Updated to ${finished.toVersion} (${when(finished.finishedAt)})`
              : `The update to ${finished.toVersion} failed (${when(finished.finishedAt)})`}
          </b>
          {finished.state === 'failed' && <span>Stopped at: {finished.step}</span>}
          <span>{finished.message}</span>
          {finished.manual && (
            <b className="text-destructive">Someone needs to fix this on the server by hand.</b>
          )}
          <span className="text-muted-foreground">Started by {finished.requestedBy}.</span>
          {finished.state === 'succeeded' && (
            <span>
              <Button variant="outline" onClick={() => window.location.reload()}>
                Reload this page to use the new version
              </Button>
            </span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {u.updateAvailable && (
          <Button
            variant="save"
            disabled={running || !u.canRun}
            onClick={() => {
              run.reset();
              setConfirming(true);
            }}
          >
            Update to {u.latestVersion}
          </Button>
        )}
        <Button
          variant="outline"
          disabled={check.isPending || running || !u.checkEnabled}
          onClick={() => check.mutate()}
        >
          {check.isPending ? 'Checking…' : 'Check now'}
        </Button>
      </div>
      <FormError error={check.error} />

      {u.updateAvailable && !u.canRun && (
        <p className="text-sm text-muted-foreground">
          Update now is not set up on this server. On the server, run{' '}
          <code>bash scripts/install.sh --update</code> (it also switches the button on).
        </p>
      )}
      {!u.updateAvailable && u.latestVersion && !u.checkError && (
        <p className="text-sm text-muted-foreground">SupportMain is up to date.</p>
      )}

      {u.changelog.length > 0 && (
        <section className="grid gap-2">
          <h3 className="text-sm font-medium">What’s new</h3>
          {u.changelog.map((entry) => (
            <div key={entry.version} className="grid gap-1 rounded-md border p-3 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <b>{entry.version}</b>
                <span className="text-muted-foreground">{entry.date ?? ''}</span>
              </div>
              {entry.actions.length > 0 && (
                <ul className="list-disc rounded-md border border-amber-500 bg-amber-500/10 p-2 pl-6">
                  {entry.actions.map((a, i) => (
                    <li key={i}>
                      <b>After updating:</b> {a}
                    </li>
                  ))}
                </ul>
              )}
              <ul className="list-disc pl-5">
                {entry.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}

      <p className="text-xs text-muted-foreground">
        Updating keeps your settings, database and files, and makes a database backup first. The
        check asks GitHub once a day for the newest release number; nothing about this server is
        sent.
      </p>

      {confirming && (
        <TimedConfirm
          title={`Update to ${u.latestVersion}?`}
          confirmLabel="Update now"
          pending={run.isPending}
          error={run.error}
          onClose={() => setConfirming(false)}
          onConfirm={() => run.mutate(u.latestVersion!)}
        >
          <p>
            SupportMain will back up the database, download {u.latestVersion}, rebuild and restart.
            The desk is unavailable for a minute or so, and everyone is signed back in afterwards if
            the restart takes longer than their session allows. If anything fails it goes back to{' '}
            {u.currentVersion} and this page says what happened.
          </p>
          {u.changelog.some((e) => e.actions.length > 0) && (
            <p className="font-medium">
              Some of these versions list things to do afterwards; read “What’s new” first.
            </p>
          )}
        </TimedConfirm>
      )}
    </div>
  );
}
