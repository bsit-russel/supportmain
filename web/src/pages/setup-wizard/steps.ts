import type { WizardStepId } from '@supportmain/shared';

export const STEP_TITLES: Record<WizardStepId, string> = {
  site: 'Site address and certificates',
  mail: 'Mail (Microsoft 365 or Google Workspace)',
  signin: 'Sign in with Microsoft',
};

export const STEP_ORDER: WizardStepId[] = ['site', 'mail', 'signin'];
