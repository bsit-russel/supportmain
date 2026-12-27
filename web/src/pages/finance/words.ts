import type { AgreementType, BillingCycle } from '@supportmain/shared';

export const TYPE_WORDS: Record<AgreementType, string> = {
  managed: 'Managed',
  block_hours: 'Block hours',
  ad_hoc: 'Ad hoc',
};

export const CYCLE_WORDS: Record<BillingCycle, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  yearly: 'Yearly',
  once_off: 'Once-off',
};
