import type { MailProviderId } from '@supportmain/shared';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { GoogleMail, ProviderToggle, useChooseProvider } from './google-step';
import { MicrosoftMail } from './mail-step';
import { SignInStep } from './signin-step';
import { SiteStep } from './site-step';
import { StagedChanges } from './staged';
import { useWizard } from './use-wizard';

/** Admin, Site: the three addresses and how certificates are made (also a step of the wizard). */
export function SiteSection() {
  const wizard = useWizard();
  if (!wizard.data) return wizard.error ? <FormError error={wizard.error} /> : null;
  return (
    <SiteStep
      key={wizard.data.site.deskHost + wizard.data.site.tlsMode}
      view={wizard.data}
      standalone
    />
  );
}

/**
 * Admin, SSO Provider: one provider at a time, chosen with the toggle and remembered; only the
 * chosen provider's own settings show. Microsoft 365 also does "Sign in with Microsoft";
 * Google Workspace is for mail (signing in with Google is not built yet).
 */
export function SsoProviderSection() {
  const wizard = useWizard();
  const [draft, setDraft] = useState<MailProviderId | null>(null);
  const choose = useChooseProvider();
  if (!wizard.data) return wizard.error ? <FormError error={wizard.error} /> : null;
  return (
    <StagedChanges
      extra={{
        dirty: draft !== null,
        save: () =>
          draft ? choose.mutateAsync(draft).then(() => setDraft(null)) : Promise.resolve(),
        undo: () => setDraft(null),
      }}
    >
      <div className="grid gap-1">
        <h2 className="text-lg font-medium">Provider</h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          Choose the one you use. An organisation uses one at a time; the other’s settings are kept
          but hidden, and you can switch back at any time.
        </p>
        <ProviderToggle view={wizard.data} draft={draft} onDraft={setDraft} />
        <FormError error={choose.error} />
      </div>
      {wizard.data.provider === 'google' ? (
        <>
          <GoogleMail view={wizard.data} standalone />
          <p className="max-w-prose rounded-md border p-2.5 text-sm text-muted-foreground">
            Signing in with Google is not built yet. If “Sign in with Microsoft” was switched on, it
            keeps working as it was set; switch the provider back to Microsoft 365 to change it.
          </p>
        </>
      ) : (
        <MicrosoftSection />
      )}
    </StagedChanges>
  );
}

/** The Microsoft 365 settings: the Entra app for mail and sign-in (also steps of the wizard). */
export function MicrosoftSection() {
  const wizard = useWizard();
  if (!wizard.data) return wizard.error ? <FormError error={wizard.error} /> : null;
  return (
    <div className="grid gap-4">
      <MicrosoftMail view={wizard.data} standalone />
      <h2 className="text-lg font-medium">Sign in with Microsoft</h2>
      <SignInStep key={String(wizard.data.microsoft.signInEnabled)} view={wizard.data} standalone />
      <p className="max-w-prose rounded-md border border-destructive p-2.5 text-sm text-muted-foreground">
        <b className="text-destructive">Keep a separate emergency account.</b> Super admins who sign
        in every day should use Microsoft. Keep one more super admin with a local password and
        authenticator on a different email address than any Microsoft account, for the day Microsoft
        or Entra is down. Confirmations follow how you signed in: Microsoft sessions confirm with a
        fresh Microsoft sign-in, password sessions with the password.
      </p>
    </div>
  );
}
