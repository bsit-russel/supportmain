import { useUnsavedGuard } from '@/lib/unsaved';
import type { MailCheckResult, MailSettingsView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { toDraft } from '@/pages/admin/mail';
import { useSetStep } from './use-wizard';

export function Part({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="grid gap-1.5 rounded-lg border p-2.5">
      <h3 className="font-medium">
        {n}. {title}
      </h3>
      {children}
    </section>
  );
}

/** The support mailbox's address, test and on switch, shared by the Microsoft 365 and Google Workspace steps. */
export function useMailboxSetup() {
  const setStep = useSetStep();
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['mail-settings'],
    queryFn: () => api<MailSettingsView>('/mail/settings'),
  });
  const [mailbox, setMailbox] = useState<string | null>(null);
  const [mailChecked, setMailChecked] = useState<MailCheckResult | null>(null);
  useUnsavedGuard(mailbox !== null && mailbox !== (settings.data?.mailboxAddress ?? ''));
  const address = mailbox ?? settings.data?.mailboxAddress ?? '';
  const saveMail = useMutation({
    mutationFn: ({ enabled, saveAddress }: { enabled: boolean; saveAddress: boolean }) =>
      api<MailSettingsView>('/mail/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...toDraft(settings.data!),
          // Only the Apply address button saves a typed address; the switch keeps the saved one.
          mailboxAddress: saveAddress ? address : settings.data!.mailboxAddress,
          enabled,
        }),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['mail-settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['setup-wizard'] });
      setMailbox(null);
      setMailChecked(null);
    },
  });
  const checkMail = useMutation({
    mutationFn: () => api<MailCheckResult>('/mail/check', { method: 'POST' }),
    onSuccess: (result) => {
      setMailChecked(result);
      if (result.ok) setStep.mutate({ step: 'mail', state: 'done' });
    },
  });

  return { settings, mailbox, setMailbox, mailChecked, saveMail, checkMail, address };
}

type MailboxSetup = ReturnType<typeof useMailboxSetup>;

/** Switch on the support mailbox: its address, a connection test and the on switch. */
export function MailboxPart({
  n,
  setup,
  ready,
  hint,
}: {
  n: number;
  setup: MailboxSetup;
  /** The provider's app is saved (and, for Google, the mailbox connected). */
  ready: boolean;
  hint: string;
}) {
  const { settings, mailbox, setMailbox, mailChecked, saveMail, checkMail, address } = setup;
  return (
    <Part n={n} title="Switch on the support mailbox">
      <label className="grid max-w-md gap-1 text-sm">
        Shared mailbox address
        <Input
          type="email"
          value={address}
          onChange={(e) => setMailbox(e.target.value)}
          autoComplete="off"
          placeholder="the mailbox customers write to"
        />
      </label>
      <p className="text-xs text-muted-foreground">
        SupportMain only reads mail that arrives after you switch it on, marks each message read
        once handled and never deletes mail.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="save"
          disabled={!settings.data || !address.trim() || !ready || saveMail.isPending}
          onClick={() =>
            saveMail.mutate({ enabled: settings.data?.enabled ?? false, saveAddress: true })
          }
        >
          Apply address
        </Button>
        <Button
          variant="outline"
          disabled={!settings.data?.mailboxAddress || checkMail.isPending || mailbox !== null}
          onClick={() => checkMail.mutate()}
        >
          Test connection
        </Button>
        {mailChecked && (
          <span role="status" className={mailChecked.ok ? 'text-sm' : 'text-sm text-destructive'}>
            {mailChecked.message}
          </span>
        )}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={settings.data?.enabled ?? false}
          disabled={!settings.data || !settings.data.mailboxAddress || saveMail.isPending}
          onChange={(e) => saveMail.mutate({ enabled: e.target.checked, saveAddress: false })}
        />
        Email to ticket is on
      </label>
      <p className="text-xs text-muted-foreground">{hint}</p>
      <FormError error={saveMail.error ?? checkMail.error} />
    </Part>
  );
}
