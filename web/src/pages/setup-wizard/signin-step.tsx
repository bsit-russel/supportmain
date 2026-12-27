import { useUnsavedGuard } from '@/lib/unsaved';
import type { WizardView } from '@supportmain/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { CodeBlock } from './code-block';
import { appliedLabel, useStaged } from './staged';
import { useSetStep, useWizardMutation, WIZARD_KEY } from './use-wizard';

/** Step 3: "Sign in with Microsoft" on the login page, using the same app as the mail step. */
export function SignInStep({
  view,
  standalone = false,
}: {
  view: WizardView;
  /** Shown as its own Admin section rather than as a wizard step. */
  standalone?: boolean;
}) {
  const ms = view.microsoft;
  const [on, setOn] = useState(ms.signInEnabled);
  const setStep = useSetStep();
  const staged = useStaged();
  const queryClient = useQueryClient();
  const save = useWizardMutation(
    () =>
      api<WizardView>('/setup-wizard/microsoft', {
        method: 'PUT',
        body: JSON.stringify({
          tenantId: ms.tenantId,
          clientId: ms.clientId,
          signInEnabled: on,
        }),
      }),
    (saved) => {
      if (saved.microsoft.signInEnabled) setStep.mutate({ step: 'signin', state: 'done' });
    },
  );
  useUnsavedGuard(on !== ms.signInEnabled);
  const ready = ms.source !== 'none';
  const applied = !!staged?.isApplied('microsoft-signin', String(on));
  const apply = () => {
    if (!staged) return save.mutate(undefined);
    const signInEnabled = on;
    // Runs after the app details (order 1), so it reads the app as saved then.
    staged.stage('microsoft-signin', 2, String(on), async () => {
      const current = queryClient.getQueryData<WizardView>(WIZARD_KEY)?.microsoft ?? ms;
      const view = await api<WizardView>('/setup-wizard/microsoft', {
        method: 'PUT',
        body: JSON.stringify({
          tenantId: current.tenantId,
          clientId: current.clientId,
          signInEnabled,
        }),
      });
      queryClient.setQueryData(WIZARD_KEY, view);
      if (view.microsoft.signInEnabled) setStep.mutate({ step: 'signin', state: 'done' });
    });
  };
  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        People can then sign in with their Microsoft work account (their own Microsoft multi-factor
        sign-in applies, so they skip SupportMain’s authenticator code). They must already exist in
        SupportMain with the same email address. <b>Password sign-in always stays available</b> as
        the way in if Microsoft is ever down or misconfigured, so test mail first and come back to
        this step afterwards.
      </p>
      {!ready && (
        <p role="alert" className="rounded-md border border-amber-500/60 p-2 text-sm">
          Enter the Microsoft 365 app details in the Mail step first. Sign-in uses the same app.
        </p>
      )}
      <section className="grid gap-1.5 rounded-lg border p-2.5">
        <h3 className="font-medium">1. Allow people to sign in with the app</h3>
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>
            In <code>https://entra.microsoft.com</code> open <b>Entra ID</b> &gt;{' '}
            <b>App registrations</b> &gt; <b>SupportMain</b>.
          </li>
          <li>
            Open <b>Authentication</b>. Under <b>Web</b> the redirect address must be exactly:
            <CodeBlock text={ms.redirectUri} label="Redirect address" />
            If it is missing, click <b>+ Add Redirect URI</b>, paste it and click <b>Save</b>. Leave
            “Implicit grant and hybrid flows” unticked.
          </li>
          <li>
            Open <b>API permissions</b>. Click <b>+ Add a permission</b> &gt; <b>Microsoft Graph</b>{' '}
            &gt; <b>Delegated permissions</b> and tick <code>openid</code>, <code>profile</code>,{' '}
            <code>email</code> and <code>User.Read</code> (<code>User.Read</code> is probably there
            already), then <b>Add permissions</b>.
          </li>
          <li>
            Click <b>Grant admin consent for your organisation</b> and <b>Yes</b>. All four now show
            a green tick. Do not add any Mail permission here.
          </li>
          <li>
            If you later move to a new desk address, add the new redirect address here as well.
          </li>
        </ol>
      </section>
      <section className="grid gap-1.5 rounded-lg border p-2.5">
        <h3 className="font-medium">2. Switch it on</h3>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={on}
            disabled={!ready}
            onChange={(e) => {
              setOn(e.target.checked);
              if (e.target.checked === ms.signInEnabled) staged?.unstage('microsoft-signin');
            }}
          />
          Show “Sign in with Microsoft” on the sign-in page
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="save"
            disabled={!ready || on === ms.signInEnabled || applied || save.isPending}
            onClick={apply}
          >
            {appliedLabel(applied)}
          </Button>
          {ms.signInEnabled && (
            <span className="text-sm text-muted-foreground">
              To test: open the address of this site in a private window and use the Microsoft
              button.
            </span>
          )}
        </div>
        <FormError error={save.error} />
      </section>
      {!standalone && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setStep.mutate({ step: 'signin', state: 'done' })}
          >
            Mark this step done
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setStep.mutate({ step: 'signin', state: 'skipped' })}
          >
            Skip for now
          </Button>
        </div>
      )}
    </div>
  );
}
