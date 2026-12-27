import type {
  BackupFileView,
  BackupRunView,
  BackupSettingsView,
  BackupsView,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { SaveBar } from '@/components/save-bar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { api, inBackground } from '@/lib/api';
import { IdentityConfirm } from './identity-confirm';

const KEY = ['admin', 'backups'];
export const MIN_BACKUP_PASSWORD = 12;

const when = (iso: string) =>
  new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

export function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** The date and time in a backup's file name, readably. */
export function fileDate(name: string): string {
  const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\d{2}(-before-restore)?\.smbk$/.exec(name);
  if (!m) return name;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}${m[6] ? ' (before a restore)' : ''}`;
}

/** Has the browser save what is at this address, without leaving the page. */
function saveFile(href: string) {
  const link = document.createElement('a');
  link.href = href;
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
}

const RUN_KINDS: Record<BackupRunView['kind'], string> = {
  backup: 'Backup',
  test: 'Test',
  restore: 'Restore',
  download: 'Download',
};

type Form = Omit<BackupSettingsView, 'hasPassphrase' | 'hasSmbPassword'> & {
  passphrase: string;
  again: string;
  smbPassword: string;
};

const formOf = (s: BackupSettingsView): Form => ({
  enabled: s.enabled,
  runAt: s.runAt,
  keepDaily: s.keepDaily,
  keepWeekly: s.keepWeekly,
  targetType: s.targetType,
  targetPath: s.targetPath,
  smbHost: s.smbHost,
  smbShare: s.smbShare,
  smbFolder: s.smbFolder,
  smbUser: s.smbUser,
  passphrase: '',
  again: '',
  smbPassword: '',
});

/**
 * Changes that need the person's own password: a new backup password, a new destination, or
 * fewer backups than before.
 */
export function needsConfirm(form: Form, saved: BackupSettingsView): boolean {
  if (form.passphrase !== '' || form.targetType !== saved.targetType) return true;
  if (form.keepDaily < saved.keepDaily || form.keepWeekly < saved.keepWeekly) return true;
  if (saved.enabled && !form.enabled) return true;
  if (form.targetType === 'path') return form.targetPath !== saved.targetPath;
  if (form.targetType === 'smb') {
    return (
      form.smbPassword !== '' ||
      (['smbHost', 'smbShare', 'smbFolder', 'smbUser'] as const).some((k) => form[k] !== saved[k])
    );
  }
  return false;
}

/**
 * Settings, Admin, Backups (super admins only): where backups
 * go and when, Back up now, and restoring one.
 */
export function BackupsTab() {
  const queryClient = useQueryClient();
  const view = useQuery({
    queryKey: KEY,
    queryFn: () => api<BackupsView>('/backups'),
    retry: false,
  });
  const busy = view.data?.runs.some((r) => r.state === 'requested' || r.state === 'running');
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(
      () => void inBackground(() => view.refetch({ cancelRefetch: false })),
      3000,
    );
    return () => clearInterval(timer);
  }, [busy, view]);

  const set = (next: BackupsView) => queryClient.setQueryData(KEY, next);
  const [draft, setDraft] = useState<Form | null>(null);
  const [confirmSave, setConfirmSave] = useState(false);
  const [restoring, setRestoring] = useState<BackupFileView | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const [mailOff, setMailOff] = useState(false);
  const [downloading, setDownloading] = useState<BackupFileView | null>(null);
  /** The download being prepared for this window; it is fetched as soon as it is ready. */
  const [awaited, setAwaited] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: ({ form, password }: { form: Form; password?: string }) => {
      const { passphrase, again, smbPassword, ...rest } = form;
      void again; // Only typed to catch a slip: it is not sent.
      return api<BackupsView>('/backups/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...rest,
          ...(passphrase ? { passphrase } : {}),
          ...(smbPassword ? { smbPassword } : {}),
          ...(password !== undefined ? { password } : {}),
        }),
      });
    },
    onSuccess: (next) => {
      set(next);
      setDraft(null);
      setConfirmSave(false);
    },
  });
  const act = useMutation({
    mutationFn: (what: 'run' | 'test') => api<BackupsView>(`/backups/${what}`, { method: 'POST' }),
    onSuccess: set,
  });
  const restore = useMutation({
    mutationFn: (input: { file: BackupFileView; passphrase: string; password: string }) =>
      api<BackupsView>('/backups/restore', {
        method: 'POST',
        body: JSON.stringify({
          name: input.file.name,
          location: input.file.location,
          passphrase: input.passphrase,
          password: input.password,
          mailOff,
        }),
      }),
    onSuccess: (next) => {
      set(next);
      setRestoring(null);
    },
  });

  const download = useMutation({
    mutationFn: (input: { file: BackupFileView; password: string }) =>
      api<BackupsView>('/backups/download', {
        method: 'POST',
        body: JSON.stringify({
          name: input.file.name,
          location: input.file.location,
          password: input.password,
        }),
      }),
    onSuccess: (next) => {
      set(next);
      setDownloading(null);
      setAwaited(next.runs.find((r) => r.kind === 'download')?.id ?? null);
    },
  });
  const awaitedState = view.data?.runs.find((r) => r.id === awaited)?.state;
  useEffect(() => {
    if (awaited && awaitedState === 'succeeded') saveFile(`/api/backups/download/${awaited}`);
  }, [awaited, awaitedState]);

  if (view.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (view.isError) return <FormError error={view.error} />;
  const { settings, runs, files } = view.data;
  const form = draft ?? formOf(settings);
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(formOf(settings));
  const change = (values: Partial<Form>) => setDraft({ ...form, ...values });
  const passwordProblem =
    form.passphrase === ''
      ? null
      : form.passphrase.length < MIN_BACKUP_PASSWORD
        ? `The backup password needs at least ${MIN_BACKUP_PASSWORD} characters.`
        : form.passphrase !== form.again
          ? 'The two backup passwords are not the same.'
          : null;
  const trySave = () => {
    if (needsConfirm(form, settings)) {
      save.reset();
      setConfirmSave(true);
    } else save.mutate({ form });
  };
  const restoreRunning = runs.some((r) => r.kind === 'restore' && r.state === 'running');

  const field = (id: keyof Form & string, label: string, props: React.ComponentProps<'input'>) => (
    <div className="grid gap-1">
      <Label htmlFor={`backup-${id}`}>{label}</Label>
      <Input id={`backup-${id}`} {...props} />
    </div>
  );

  return (
    <div className="grid max-w-3xl gap-3">
      <p className="text-sm text-muted-foreground">
        A backup holds the database and every attachment, encrypted with the backup password. One
        copy always goes to the <code>backups</code> folder on the server.
      </p>

      <section className="grid gap-2 rounded-md border p-3">
        <h3 className="text-sm font-medium">Backup password</h3>
        <p className="text-sm text-muted-foreground">
          {settings.hasPassphrase
            ? 'A password is set. A new one applies to new backups only: older ones still need the old one.'
            : 'No backups are made until you set one. Keep it somewhere safe and share it with your admins: without it a backup can’t be opened.'}
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          {field('passphrase', settings.hasPassphrase ? 'New password' : 'Password', {
            type: 'password',
            autoComplete: 'new-password',
            value: form.passphrase,
            onChange: (e) => change({ passphrase: e.target.value }),
          })}
          {field('again', 'Type it again', {
            type: 'password',
            autoComplete: 'new-password',
            value: form.again,
            onChange: (e) => change({ again: e.target.value }),
          })}
        </div>
      </section>

      <section className="grid gap-2 rounded-md border p-3">
        <h3 className="text-sm font-medium">When</h3>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => change({ enabled: e.target.checked })}
          />
          Back up every night
        </label>
        <div className="grid gap-2 sm:grid-cols-3">
          {field('runAt', 'Time', {
            type: 'time',
            value: form.runAt,
            onChange: (e) => change({ runAt: e.target.value }),
          })}
          {field('keepDaily', 'Daily copies to keep', {
            type: 'number',
            min: 1,
            max: 60,
            value: form.keepDaily,
            onChange: (e) => change({ keepDaily: Number(e.target.value) }),
          })}
          {field('keepWeekly', 'Weekly copies to keep', {
            type: 'number',
            min: 0,
            max: 52,
            value: form.keepWeekly,
            onChange: (e) => change({ keepWeekly: Number(e.target.value) }),
          })}
        </div>
      </section>

      <section className="grid gap-2 rounded-md border p-3">
        <h3 className="text-sm font-medium">Second copy</h3>
        <div className="grid gap-1">
          <Label htmlFor="backup-target">Where</Label>
          <Select
            id="backup-target"
            value={form.targetType}
            onChange={(e) => change({ targetType: e.target.value as Form['targetType'] })}
          >
            <option value="none">No second copy</option>
            <option value="smb">NAS or Windows share (SMB)</option>
            <option value="path">A mounted folder on the server</option>
          </Select>
        </div>
        {form.targetType === 'none' && (
          <p className="text-sm text-muted-foreground">
            A copy only on this server will not survive its disk failing.
          </p>
        )}
        {form.targetType === 'path' && (
          <>
            {field('targetPath', 'Folder', {
              placeholder: '/mnt/nas/supportmain',
              value: form.targetPath,
              onChange: (e) => change({ targetPath: e.target.value }),
            })}
            <p className="text-sm text-muted-foreground">
              Mount the drive or share under <code>/mnt</code> on the server, and make the folder
              first.
            </p>
          </>
        )}
        {form.targetType === 'smb' && (
          <div className="grid gap-2 sm:grid-cols-2">
            {field('smbHost', 'NAS IP address or name', {
              placeholder: '192.168.1.20',
              value: form.smbHost,
              onChange: (e) => change({ smbHost: e.target.value }),
            })}
            {field('smbShare', 'Share name', {
              placeholder: 'backups',
              value: form.smbShare,
              onChange: (e) => change({ smbShare: e.target.value }),
            })}
            {field('smbFolder', 'Folder in the share (optional)', {
              value: form.smbFolder,
              onChange: (e) => change({ smbFolder: e.target.value }),
            })}
            {field('smbUser', 'User name', {
              autoComplete: 'off',
              value: form.smbUser,
              onChange: (e) => change({ smbUser: e.target.value }),
            })}
            {field('smbPassword', 'NAS password', {
              type: 'password',
              autoComplete: 'new-password',
              placeholder: settings.hasSmbPassword ? 'Saved (type to change)' : '',
              value: form.smbPassword,
              onChange: (e) => change({ smbPassword: e.target.value }),
            })}
          </div>
        )}
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="save"
          disabled={busy || dirty || act.isPending || !settings.hasPassphrase}
          onClick={() => act.mutate('run')}
        >
          Back up now
        </Button>
        {settings.targetType !== 'none' && (
          <Button
            variant="outline"
            disabled={busy || dirty || act.isPending}
            onClick={() => act.mutate('test')}
          >
            Test the second copy’s connection
          </Button>
        )}
        {dirty && <span className="text-sm text-muted-foreground">Save your changes first.</span>}
      </div>
      <FormError error={act.error ?? (confirmSave ? null : save.error)} />
      {restoreRunning && (
        <p role="status" className="text-sm">
          Restoring. You will be signed out when it finishes.
        </p>
      )}

      {runs.length > 0 && (
        <section className="grid gap-1.5">
          <h3 className="text-sm font-medium">Recent activity</h3>
          {runs.slice(0, 5).map((run) => (
            <div
              key={run.id}
              className={`grid gap-0.5 rounded-md border p-2 text-sm ${run.state === 'failed' ? 'border-destructive' : ''}`}
            >
              <div className="flex flex-wrap justify-between gap-2">
                <b>
                  {RUN_KINDS[run.kind]}
                  {run.state === 'succeeded'
                    ? ' worked'
                    : run.state === 'failed'
                      ? ' failed'
                      : ' busy…'}
                </b>
                <span className="text-muted-foreground">
                  {when(run.requestedAt)} ·{' '}
                  {run.trigger === 'schedule' ? 'Nightly' : (run.requestedBy ?? 'Someone')}
                </span>
              </div>
              {run.state === 'running' && run.step && <span>{run.step}</span>}
              {run.message && <span>{run.message}</span>}
              {run.kind === 'backup' && run.state === 'succeeded' && run.sizeBytes !== null && (
                <span className="text-muted-foreground">
                  {sizeText(run.sizeBytes)}
                  {run.copyState === 'copied' ? ', second copy made' : ''}
                </span>
              )}
              {run.copyMessage && run.state !== 'failed' && (
                <span className="text-amber-600">{run.copyMessage}</span>
              )}
            </div>
          ))}
        </section>
      )}

      {files.length > 0 && (
        <section className="grid gap-1.5">
          <h3 className="text-sm font-medium">Saved backups</h3>
          <div className="grid max-h-80 overflow-y-auto rounded-md border">
            {files.map((file) => (
              <div
                key={`${file.location}-${file.name}`}
                className="flex flex-wrap items-center justify-between gap-2 border-b p-2 text-sm last:border-b-0"
              >
                <span>{fileDate(file.name)}</span>
                <span className="text-muted-foreground">
                  {file.location === 'local' ? 'Server' : 'Second copy'} ·{' '}
                  {sizeText(file.sizeBytes)}
                </span>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    download.reset();
                    setDownloading(file);
                  }}
                >
                  Download
                </Button>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    restore.reset();
                    setRestorePassword('');
                    setMailOff(false);
                    setRestoring(file);
                  }}
                >
                  Restore
                </Button>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            If the desk itself is broken, or on a new server, restore from the server with{' '}
            <code>bash scripts/restore.sh</code>.
          </p>
        </section>
      )}

      <SaveBar
        dirty={dirty}
        pending={save.isPending}
        saved={save.isSuccess}
        disabled={passwordProblem !== null}
        onSave={trySave}
        onUndo={() => {
          setDraft(null);
          save.reset();
        }}
        note={passwordProblem}
      />

      {confirmSave && (
        <IdentityConfirm
          title="Save the backup settings?"
          confirmLabel="Save"
          pending={save.isPending}
          error={save.error}
          onClose={() => setConfirmSave(false)}
          onConfirm={(password) => save.mutate({ form, password })}
        >
          <p>
            This changes the backup password, where copies of all your data go, or how many are
            kept.
          </p>
        </IdentityConfirm>
      )}
      {downloading && (
        <IdentityConfirm
          title={`Download the backup of ${fileDate(downloading.name)}?`}
          confirmLabel="Download"
          pending={download.isPending}
          error={download.error}
          onClose={() => setDownloading(null)}
          onConfirm={(password) => download.mutate({ file: downloading, password })}
        >
          <p>
            The file holds all your data, still locked with the backup password it was made with.
            Keep it somewhere safe.
          </p>
        </IdentityConfirm>
      )}
      {restoring && (
        <IdentityConfirm
          title={`Restore the backup of ${fileDate(restoring.name)}?`}
          confirmLabel="Restore"
          pending={restore.isPending}
          error={restore.error}
          onClose={() => setRestoring(null)}
          onConfirm={(password) =>
            restore.mutate({ file: restoring, passphrase: restorePassword, password })
          }
        >
          <p>
            Everything goes back to how it was then. Tickets, replies and changes made since are
            removed, and everyone is signed out. People, roles and passwords go back too, so check
            who has access afterwards. Ask everyone to stop working first.
          </p>
          <div className="grid gap-1">
            <Label htmlFor="restore-passphrase">That backup’s password</Label>
            <Input
              id="restore-passphrase"
              type="password"
              autoComplete="off"
              value={restorePassword}
              onChange={(e) => setRestorePassword(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={mailOff}
              onChange={(e) => setMailOff(e.target.checked)}
            />
            Leave email switched off (another server still reads the mailbox)
          </label>
        </IdentityConfirm>
      )}
    </div>
  );
}
