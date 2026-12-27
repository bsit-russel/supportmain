import { useUnsavedGuard } from '@/lib/unsaved';
import type { WizardCheckResult, WizardView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { CodeBlock } from './code-block';
import { GoogleMail, ProviderToggle } from './google-step';
import { MailboxPart, Part, useMailboxSetup } from './mailbox-part';
import { appliedLabel, useStaged } from './staged';
import { useSetStep, useWizardMutation, WIZARD_KEY } from './use-wizard';

/** Step 2: the mail provider's app and the support mailbox, with every click written out. */
export function MailStep({ view }: { view: WizardView }) {
  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        SupportMain reads the support mailbox and sends replies from it. Nothing is read or sent
        until you finish this step and switch email on. Choose the kind of mail you use (one at a
        time; the choice is remembered):
      </p>
      <ProviderToggle view={view} />
      {view.provider === 'google' ? <GoogleMail view={view} /> : <MicrosoftMail view={view} />}
    </div>
  );
}

/** The Microsoft 365 app and its mailbox permission; `standalone` is Admin, Microsoft 365. */
export function MicrosoftMail({
  view,
  standalone = false,
}: {
  view: WizardView;
  standalone?: boolean;
}) {
  const ms = view.microsoft;
  const [tenantId, setTenantId] = useState(ms.tenantId);
  const [clientId, setClientId] = useState(ms.clientId);
  const [secret, setSecret] = useState('');
  const [objectId, setObjectId] = useState('');
  const [tested, setTested] = useState<WizardCheckResult | null>(null);
  const setStep = useSetStep();
  const staged = useStaged();
  const queryClient = useQueryClient();

  const saveApp = useWizardMutation(
    () =>
      api<WizardView>('/setup-wizard/microsoft', {
        method: 'PUT',
        body: JSON.stringify({
          tenantId,
          clientId,
          ...(secret.trim() ? { clientSecret: secret.trim() } : {}),
          signInEnabled: ms.signInEnabled,
        }),
      }),
    () => {
      setSecret('');
      setTested(null);
    },
  );
  const testApp = useMutation({
    mutationFn: () => api<WizardCheckResult>('/setup-wizard/microsoft/test', { method: 'POST' }),
    onSuccess: setTested,
  });

  const mailSetup = useMailboxSetup();
  const { address } = mailSetup;

  const appDirty =
    tenantId.trim() !== ms.tenantId || clientId.trim() !== ms.clientId || secret.trim() !== '';
  useUnsavedGuard(appDirty);
  // With a Save bar on the page, Apply holds these values until the bar's Save (values locked in now).
  const appSignature = JSON.stringify([tenantId.trim(), clientId.trim(), secret.trim()]);
  const appApplied = !!staged?.isApplied('microsoft-app', appSignature);
  // Typing the saved values back means there is nothing left to apply.
  useEffect(() => {
    if (!appDirty) staged?.unstage('microsoft-app');
  }, [appDirty, staged]);
  const applyApp = () => {
    if (!staged) return saveApp.mutate(undefined);
    const applied = { secret: secret.trim() };
    const body = {
      tenantId,
      clientId,
      ...(secret.trim() ? { clientSecret: secret.trim() } : {}),
    };
    staged.stage('microsoft-app', 1, appSignature, async () => {
      const current = queryClient.getQueryData<WizardView>(WIZARD_KEY);
      const saved = await api<WizardView>('/setup-wizard/microsoft', {
        method: 'PUT',
        body: JSON.stringify({
          ...body,
          signInEnabled: current?.microsoft.signInEnabled ?? ms.signInEnabled,
        }),
      });
      queryClient.setQueryData(WIZARD_KEY, saved);
      // The secret is saved now; one typed since Apply stays in the box.
      setSecret((now) => (now.trim() === applied.secret ? '' : now));
    });
  };
  const appSaved = ms.source !== 'none';
  const script = `$AppId    = "${clientId.trim() || 'APPLICATION-CLIENT-ID'}"
$ObjectId = "${objectId.trim() || 'ENTERPRISE-APP-OBJECT-ID'}"
$Mailbox  = "${address.trim() || 'support@yourcompany.co.za'}"

New-ServicePrincipal -AppId $AppId -ObjectId $ObjectId -DisplayName "SupportMain"
New-ManagementScope -Name "SupportMain mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq '$Mailbox'"
New-ManagementRoleAssignment -App $AppId -Role "Application Mail.Send" -CustomResourceScope "SupportMain mailbox"
New-ManagementRoleAssignment -App $AppId -Role "Application Mail.ReadWrite" -CustomResourceScope "SupportMain mailbox"`;

  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        This takes about 20 minutes and needs an account that is a <b>Global Administrator</b> in
        Microsoft 365. The same app is used for mail now and for “Sign in with Microsoft” in the
        next step. The mailbox address is typed here only; it is never part of the software.
      </p>

      <Part n={1} title="Make the app in Microsoft Entra">
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>
            Open <code>https://entra.microsoft.com</code> and sign in with your admin account.
          </li>
          <li>
            In the left menu open <b>Entra ID</b> (called <b>Identity</b> on some tenants) &gt;{' '}
            <b>App registrations</b>, then click <b>+ New registration</b>.
          </li>
          <li>
            <b>Name:</b> <code>SupportMain</code>. <b>Supported account types:</b> “Accounts in this
            organizational directory only (single tenant)”.
          </li>
          <li>
            <b>Redirect URI:</b> choose <b>Web</b> and paste this address, then click{' '}
            <b>Register</b>:
            <CodeBlock text={ms.redirectUri} label="Redirect address" />
          </li>
          <li>
            On the app’s <b>Overview</b> page copy the <b>Directory (tenant) ID</b> and the{' '}
            <b>Application (client) ID</b> into the boxes below.
          </li>
          <li>
            Open <b>Certificates &amp; secrets</b> &gt; <b>Client secrets</b> &gt;{' '}
            <b>+ New client secret</b>. Description <code>SupportMain</code>, expires{' '}
            <b>12 months</b>, click <b>Add</b>.
          </li>
          <li>
            Copy the <b>Value</b> column straight away (it is shown only once; not the “Secret ID”)
            into the secret box below. Put a reminder in your calendar for about 11 months from now
            to make a new secret.
          </li>
          <li>
            <b>Do not</b> add any Mail permission under <b>API permissions</b>. A mail permission
            added there would reach every mailbox in the company; step 2 below limits the app to the
            one support mailbox instead.
          </li>
        </ol>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            Directory (tenant) ID
            <Input
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              autoComplete="off"
            />
          </label>
          <label className="grid gap-1 text-sm">
            Application (client) ID
            <Input
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              autoComplete="off"
            />
          </label>
        </div>
        <label className="grid max-w-md gap-1 text-sm">
          Client secret value
          <Input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            autoComplete="off"
            placeholder={ms.hasSecret ? 'A secret is saved (type a new one to replace it)' : ''}
          />
        </label>
        {ms.source === 'server' && (
          <p className="text-xs text-muted-foreground">
            These values currently come from the server’s settings file. Saving here stores them in
            SupportMain instead (the secret encrypted) and they take over straight away.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="save"
            disabled={
              saveApp.isPending || (!appDirty && appSaved) || appApplied || !tenantId || !clientId
            }
            onClick={applyApp}
          >
            {appliedLabel(appApplied)}
          </Button>
          <Button
            variant="outline"
            disabled={!appSaved || appDirty || testApp.isPending}
            title={appDirty ? 'Save the app details first' : undefined}
            onClick={() => testApp.mutate()}
          >
            Test the app details
          </Button>
          {tested && (
            <span role="status" className={tested.ok ? 'text-sm' : 'text-sm text-destructive'}>
              {tested.message}
            </span>
          )}
        </div>
        <FormError error={saveApp.error ?? testApp.error} />
      </Part>

      <Part n={2} title="Let the app use only the support mailbox">
        <p className="text-sm text-muted-foreground">
          This uses PowerShell on your Windows PC. First check the shared mailbox exists: in{' '}
          <code>https://admin.cloud.microsoft</code> go to <b>Teams &amp; groups</b> &gt;{' '}
          <b>Shared mailboxes</b> and note its full address (use <b>+ Add a shared mailbox</b> if it
          does not exist yet).
        </p>
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>
            In Entra open <b>Entra ID</b> &gt; <b>Enterprise applications</b>, search for{' '}
            <code>SupportMain</code>, open it and copy the <b>Object ID</b> from its Overview page (
            <b>not</b> the Object ID on the App registration page; mixing them up is the most common
            mistake) into the box below.
          </li>
          <li>Type the support mailbox’s full address below.</li>
          <li>
            Open <b>PowerShell</b> as Administrator. One time only, install the Exchange module and
            allow it to load, answering <b>Y</b> to the questions:
            <CodeBlock
              text={`Install-Module ExchangeOnlineManagement -Scope CurrentUser\nSet-ExecutionPolicy -Scope CurrentUser RemoteSigned`}
            />
          </li>
          <li>
            Connect (a Microsoft window opens; sign in with your admin account):
            <CodeBlock text="Connect-ExchangeOnline" />
          </li>
          <li>
            Paste this. Your values are already filled in; a red error means something is wrong
            (copy the error text, it contains no secrets):
            <CodeBlock text={script} label="PowerShell commands" />
          </li>
          <li>
            Check it (it can take up to an hour to apply, so try again later if it is not right
            yet):
            <CodeBlock
              text={`Test-ServicePrincipalAuthorization -Identity "${clientId.trim() || 'APPLICATION-CLIENT-ID'}" -Resource "${address.trim() || 'support@yourcompany.co.za'}"`}
            />
            Expect two rows, <b>Application Mail.Send</b> and <b>Application Mail.ReadWrite</b>,
            both with <b>InScope True</b>. Run it again with your own mailbox as the resource:{' '}
            <b>InScope False</b> proves the app cannot reach anyone else’s mail.
          </li>
          <li>
            Disconnect: <code>Disconnect-ExchangeOnline -Confirm:$false</code>
          </li>
        </ol>
        <label className="grid max-w-md gap-1 text-sm">
          Enterprise application Object ID (only used to fill in the commands; not saved)
          <Input
            value={objectId}
            onChange={(e) => setObjectId(e.target.value)}
            autoComplete="off"
          />
        </label>
      </Part>

      {!standalone && (
        <>
          <MailboxPart
            n={3}
            setup={mailSetup}
            ready={appSaved}
            hint={
              'If the test says “ErrorAccessDenied”, the Exchange roles from part 2 have not applied yet (wait up to an hour) or the app ID or mailbox was mistyped.'
            }
          />
        </>
      )}

      {!standalone && (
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
      )}
    </div>
  );
}
