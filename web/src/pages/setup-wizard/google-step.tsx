import { useUnsavedGuard } from '@/lib/unsaved';
import type { MailProviderId, WizardCheckResult, WizardView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { CodeBlock } from './code-block';
import { MailboxPart, Part, useMailboxSetup } from './mailbox-part';
import { appliedLabel, useStaged } from './staged';
import { useSetStep, useWizardMutation, WIZARD_KEY } from './use-wizard';

const PROVIDERS: { id: MailProviderId; label: string }[] = [
  { id: 'microsoft', label: 'Microsoft 365' },
  { id: 'google', label: 'Google Workspace' },
];

/** One mail provider is used at a time; the choice is saved and its own settings show. */
export function useChooseProvider() {
  return useWizardMutation((provider: MailProviderId) =>
    api<WizardView>('/setup-wizard/mail-provider', {
      method: 'PUT',
      body: JSON.stringify({ provider }),
    }),
  );
}

/**
 * With `draft` and `onDraft` the choice is only drafted (the page's Save bar saves it, as in
 * Admin, SSO Provider); without them it is saved as soon as it is picked (the wizard's Mail step).
 */
export function ProviderToggle({
  view,
  draft,
  onDraft,
}: {
  view: WizardView;
  draft?: MailProviderId | null;
  onDraft?: (provider: MailProviderId | null) => void;
}) {
  const choose = useChooseProvider();
  const shown = draft ?? view.provider;
  return (
    <div className="grid gap-1">
      <div role="radiogroup" aria-label="Mail provider" className="flex flex-wrap gap-2">
        {PROVIDERS.map((p) => (
          <label key={p.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
            <input
              type="radio"
              name="mail-provider"
              checked={shown === p.id}
              disabled={choose.isPending}
              onChange={() =>
                onDraft ? onDraft(p.id === view.provider ? null : p.id) : choose.mutate(p.id)
              }
            />
            {p.label}
          </label>
        ))}
      </div>
      <FormError error={choose.error} />
    </div>
  );
}

const OUTCOMES: Record<string, { ok: boolean; text: string }> = {
  connected: {
    ok: true,
    text: 'Connected. SupportMain can now read and send as the support mailbox.',
  },
  denied: {
    ok: false,
    text: 'Google was told no, so nothing was connected. Click Connect to try again.',
  },
  wrong_account: {
    ok: false,
    text: 'Google signed in as a different account from the support mailbox address, so nothing was connected. Click Connect and sign in as the support mailbox (not as yourself).',
  },
  expired: {
    ok: false,
    text: 'That sign-in took too long or did not start here. Click Connect to try again.',
  },
  failed: {
    ok: false,
    text: 'Google would not finish the sign-in. Check the Client ID and secret, then click Connect again.',
  },
};

/** What Google sent the browser back with (`?google=connected` and so on), shown once. */
function useOutcome() {
  const [outcome] = useState(() => {
    const key = new URLSearchParams(window.location.search).get('google');
    return key ? (OUTCOMES[key] ?? null) : null;
  });
  return outcome;
}

/**
 * Google Workspace mail: the Google Cloud app, signing in as the support mailbox, and the
 * mailbox itself. `standalone` is Admin, SSO Provider; otherwise it is the wizard's Mail step.
 */
export function GoogleMail({
  view,
  standalone = false,
}: {
  view: WizardView;
  standalone?: boolean;
}) {
  const g = view.google;
  const [clientId, setClientId] = useState(g.clientId);
  const [secret, setSecret] = useState('');
  const [tested, setTested] = useState<WizardCheckResult | null>(null);
  const outcome = useOutcome();
  const setStep = useSetStep();
  const mailSetup = useMailboxSetup();
  const staged = useStaged();
  const queryClient = useQueryClient();

  const save = useWizardMutation(
    () =>
      api<WizardView>('/setup-wizard/google', {
        method: 'PUT',
        body: JSON.stringify({
          clientId,
          ...(secret.trim() ? { clientSecret: secret.trim() } : {}),
        }),
      }),
    () => {
      setSecret('');
      setTested(null);
    },
  );
  const connect = useMutation({
    mutationFn: () => api<{ url: string }>('/setup-wizard/google/connect', { method: 'POST' }),
    // Google's own page asks the admin to sign in as the support mailbox and allow access.
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const disconnect = useWizardMutation(() =>
    api<WizardView>('/setup-wizard/google/disconnect', { method: 'POST' }),
  );
  const test = useMutation({
    mutationFn: () => api<WizardCheckResult>('/setup-wizard/google/test', { method: 'POST' }),
    onSuccess: setTested,
  });

  const saved = g.hasSecret;
  const dirty = clientId.trim() !== g.clientId || secret.trim() !== '';
  const connected = g.connectedAddress !== null;
  useUnsavedGuard(dirty);
  const appSignature = JSON.stringify([clientId.trim(), secret.trim()]);
  const applied = !!staged?.isApplied('google-app', appSignature);
  // Typing the saved values back means there is nothing left to apply.
  useEffect(() => {
    if (!dirty) staged?.unstage('google-app');
  }, [dirty, staged]);
  const apply = () => {
    if (!staged) return save.mutate(undefined);
    const appliedSecret = secret.trim();
    const body = JSON.stringify({
      clientId,
      ...(secret.trim() ? { clientSecret: secret.trim() } : {}),
    });
    staged.stage('google-app', 1, appSignature, async () => {
      const view = await api<WizardView>('/setup-wizard/google', { method: 'PUT', body });
      queryClient.setQueryData(WIZARD_KEY, view);
      setSecret((now) => (now.trim() === appliedSecret ? '' : now));
    });
  };

  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        This takes about 20 minutes and needs a Google Workspace admin account. SupportMain signs in
        <b> as the support mailbox itself</b>, so what it is given reaches that one mailbox and
        nothing else (Google’s “domain-wide delegation” cannot be limited to one mailbox, so it is
        not used). The mailbox address is typed here only; it is never part of the software.
      </p>
      {outcome && (
        <p
          role="status"
          className={
            outcome.ok
              ? 'rounded-md border border-teal-600/50 p-2 text-sm'
              : 'rounded-md border border-destructive p-2 text-sm text-destructive'
          }
        >
          {outcome.text}
        </p>
      )}

      <Part n={1} title="Make the app in Google Cloud">
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>
            Open <code>https://console.cloud.google.com</code> and sign in with your Workspace admin
            account. At the top, click the project picker &gt; <b>New project</b>. Name it{' '}
            <code>SupportMain</code>, leave <b>Organization</b> as your company, click <b>Create</b>
            and make sure it is the selected project.
          </li>
          <li>
            Open the menu &gt; <b>APIs &amp; Services</b> &gt; <b>Library</b>, search for{' '}
            <b>Gmail API</b>, open it and click <b>Enable</b>.
          </li>
          <li>
            Open <b>APIs &amp; Services</b> &gt; <b>OAuth consent screen</b> (called{' '}
            <b>Google Auth Platform</b> on newer accounts) and click <b>Get started</b>. App name{' '}
            <code>SupportMain</code>, your admin address as the support email. For <b>Audience</b>{' '}
            choose <b>Internal</b>: only people in your company can use it, no Google review is
            needed and the sign-in does not expire after 7 days. Add your admin address as the
            contact and finish.
          </li>
          <li>
            Under <b>Data access</b> (or <b>Scopes</b>) click <b>Add or remove scopes</b>, find the{' '}
            <b>Gmail API</b> scope ending in <code>/auth/gmail.modify</code>, tick it and click{' '}
            <b>Update</b>, then <b>Save</b>. This is the only permission asked for: reading and
            sending mail for the mailbox that signs in.
          </li>
          <li>
            Open <b>Clients</b> (or <b>Credentials</b> &gt; <b>+ Create credentials</b> &gt;{' '}
            <b>OAuth client ID</b>). <b>Application type:</b> Web application. Name{' '}
            <code>SupportMain</code>. Under <b>Authorized redirect URIs</b> click <b>+ Add URI</b>{' '}
            and paste this address exactly, then <b>Create</b>:
            <CodeBlock text={g.redirectUri} label="Redirect address" />
            Google only accepts a redirect address on a real public domain name over https, so this
            needs your real site address from the Site step (not an IP address or a private name
            such as <code>.test</code> or <code>.local</code>).
          </li>
          <li>
            Copy the <b>Client ID</b> and the <b>Client secret</b> into the boxes below.
          </li>
        </ol>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            Client ID
            <Input
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              autoComplete="off"
              placeholder="….apps.googleusercontent.com"
            />
          </label>
          <label className="grid gap-1 text-sm">
            Client secret
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete="off"
              placeholder={g.hasSecret ? 'A secret is saved (type a new one to replace it)' : ''}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="save"
            disabled={save.isPending || (!dirty && saved) || applied || !clientId.trim()}
            onClick={apply}
          >
            {appliedLabel(applied)}
          </Button>
        </div>
        <FormError error={save.error} />
      </Part>

      <Part n={2} title="Sign in as the support mailbox">
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>
            Make sure the support mailbox is a normal Google Workspace <b>user</b> (not a Google
            Group). Give it a strong password and <b>do not change it</b> without reconnecting here:
            Google switches the connection off when that mailbox’s password changes.
          </li>
          <li>
            Click <b>{connected ? 'Reconnect' : 'Connect'}</b> below. Google opens; sign in{' '}
            <b>as the support mailbox</b> (not as yourself), then click <b>Allow</b>. You come back
            here.
          </li>
          <li>
            If Google says the app is blocked, a Workspace admin must allow it: Admin console &gt;{' '}
            <b>Security</b> &gt; <b>Access and data control</b> &gt; <b>API controls</b> &gt;{' '}
            <b>Manage Third-Party App Access</b> &gt; <b>Configure new app</b>, find the app by its
            Client ID and choose <b>Trusted</b>.
          </li>
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            disabled={!saved || dirty || connect.isPending}
            title={dirty ? 'Save the app details first' : undefined}
            onClick={() => connect.mutate()}
          >
            {connected ? 'Reconnect' : 'Connect'}
          </Button>
          <Button
            variant="outline"
            disabled={!connected || test.isPending}
            onClick={() => test.mutate()}
          >
            Test the sign-in
          </Button>
          <Button
            variant="ghost"
            disabled={!connected || disconnect.isPending}
            onClick={() => disconnect.mutate(undefined)}
          >
            Disconnect
          </Button>
        </div>
        <p role="status" className="text-sm">
          {connected
            ? `Connected as ${g.connectedAddress}.`
            : saved
              ? 'Not connected yet.'
              : 'Save the app details in part 1 first.'}
        </p>
        {tested && (
          <p role="status" className={tested.ok ? 'text-sm' : 'text-sm text-destructive'}>
            {tested.message}
          </p>
        )}
        <FormError error={connect.error ?? disconnect.error ?? test.error} />
      </Part>

      {!standalone && (
        <>
          <MailboxPart
            n={3}
            setup={mailSetup}
            ready={connected}
            hint="If the test says Google is signed in as a different address, the address above is not the mailbox you signed in as: fix the address or click Reconnect. If it says Google no longer accepts the sign-in, click Reconnect in part 2."
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setStep.mutate({ step: 'mail', state: 'done' })}
            >
              Mark this step done
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setStep.mutate({ step: 'mail', state: 'skipped' })}
            >
              Skip for now
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
