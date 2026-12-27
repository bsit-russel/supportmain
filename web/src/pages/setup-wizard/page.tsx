import type { WizardStepId, WizardView } from '@supportmain/shared';
import { Check, Circle, MinusCircle } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { MailStep } from './mail-step';
import { SignInStep } from './signin-step';
import { SiteStep } from './site-step';
import { STEP_ORDER, STEP_TITLES } from './steps';
import { useWizard, useWizardMutation } from './use-wizard';
import { api } from '@/lib/api';

const SECTION_NOTE: Record<WizardStepId, string> = {
  site: 'Admin, Site',
  mail: 'Admin, SSO Provider (the app) and Admin, Mail (the mailbox)',
  signin: 'Admin, SSO Provider',
};

function StateIcon({ state }: { state: WizardView['steps'][WizardStepId] }) {
  if (state === 'done') return <Check className="size-4 text-teal-600" aria-label="Done" />;
  if (state === 'skipped') return <MinusCircle className="size-4" aria-label="Skipped" />;
  return <Circle className="size-4" aria-label="Not done" />;
}

/**
 * Admin, Setup: the first-run setup wizard. Each step can be done, skipped and reopened, so
 * nothing is a dead end; everything here is also reachable from the normal Admin pages.
 */
export function SetupTab() {
  const wizard = useWizard();
  const [current, setCurrent] = useState<WizardStepId>('site');
  const dismiss = useWizardMutation((dismissed: boolean) =>
    api<WizardView>('/setup-wizard/dismissed', {
      method: 'PUT',
      body: JSON.stringify({ dismissed }),
    }),
  );
  if (!wizard.data) return wizard.error ? <FormError error={wizard.error} /> : null;
  const view = wizard.data;
  return (
    <div className="grid gap-2.5">
      {view.complete && (
        <p role="status" className="rounded-md border border-teal-600/50 p-2 text-sm">
          Setup is complete, so this tab is hidden from Admin from now on. Everything it set up
          stays available in Admin, Site, SSO Provider and Mail (for example to renew the Microsoft
          client secret before it expires), and this page still opens at{' '}
          <code>/settings/admin?tab=setup</code>.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          Set SupportMain up for your organisation, one step at a time. You can skip a step and come
          back to it.
        </p>
        <Button variant="outline" size="sm" onClick={() => dismiss.mutate(!view.dismissed)}>
          {view.dismissed ? 'Show the reminder on Home again' : 'Hide the reminder on Home'}
        </Button>
      </div>
      <div className="grid gap-2.5 md:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label="Setup steps" className="grid content-start gap-1">
          {STEP_ORDER.map((id, index) => (
            <button
              key={id}
              onClick={() => setCurrent(id)}
              aria-current={current === id ? 'step' : undefined}
              className={cn(
                'flex items-center gap-2 rounded-md border px-2 py-2 text-left text-sm',
                current === id ? 'border-primary bg-accent font-medium' : 'hover:bg-accent/50',
              )}
            >
              <StateIcon state={view.steps[id]} />
              <span>
                {index + 1}. {STEP_TITLES[id]}
              </span>
            </button>
          ))}
          <p className="mt-2 text-xs text-muted-foreground">
            This is a one-off to get SupportMain running. Customising it (auto-reply, closing notes,
            reply fonts, signatures, SLA and the rest) is done in the Admin tabs, for example Admin,
            Mail.
          </p>
        </nav>
        <div className="min-w-0 rounded-lg border p-2.5">
          <h2 className="mb-2 text-lg font-medium">{STEP_TITLES[current]}</h2>
          {SECTION_NOTE[current] && (
            <p className="mb-2 text-xs text-muted-foreground">
              This is also always available in {SECTION_NOTE[current]}.
            </p>
          )}
          {current === 'site' ? (
            <SiteStep key={view.site.deskHost + view.site.tlsMode} view={view} />
          ) : current === 'mail' ? (
            <MailStep view={view} />
          ) : current === 'signin' ? (
            <SignInStep key={String(view.microsoft.signInEnabled)} view={view} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
