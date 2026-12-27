import type { WizardView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';

/** A reminder for super admins until the setup wizard is finished or hidden. */
export function SetupBanner() {
  const access = useAccess();
  const allowed = canAnywhere(access.data, 'organisation.configure');
  const wizard = useQuery({
    queryKey: ['setup-wizard'],
    queryFn: () => api<WizardView>('/setup-wizard'),
    enabled: allowed,
  });
  if (!allowed || !wizard.data?.needsAttention) return null;
  const open = Object.values(wizard.data.steps).filter((s) => s === 'open').length;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-teal-600/50 p-2.5 text-sm"
    >
      <span>
        Finish setting up SupportMain: {open} {open === 1 ? 'step is' : 'steps are'} still open
        (site address, mail, Microsoft sign-in).
      </span>
      <a
        className="font-medium underline"
        href="/settings/admin?tab=setup"
        onClick={(e) => {
          e.preventDefault();
          navigate('/settings/admin?tab=setup');
        }}
      >
        Open the setup wizard
      </a>
    </div>
  );
}
