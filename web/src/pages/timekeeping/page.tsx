import type { AuthUser } from '@supportmain/shared';
import { canAnywhere, useAccess } from '@/lib/access';
import { navigate } from '@/lib/navigation';
import { subMenuFor } from '@/lib/sub-menu';
import { cn } from '@/lib/utils';
import { AgreementsPage } from '@/pages/finance/agreements';
import { SlaReportPage } from '@/pages/timesheets/sla-report';
import { TimeReportPage } from '@/pages/timesheets/time-report';
import { TimesheetPage } from '@/pages/timesheets/timesheet';

/**
 * Timekeeping: the person's timesheet, and the time
 * report for people with reporting rights, the SLA report, and the Agreements table for the
 * groups ticked for Finance. Its sub-pages are in the second menu beside the
 * main one (`subMenuFor`); on small screens they are tabs here.
 */
export function TimekeepingPage({ user, path }: { user: AuthUser; path: string }) {
  const access = useAccess();
  const report = path === '/timekeeping/report' && canAnywhere(access.data, 'reports.view');
  const sla = path === '/timekeeping/sla' && canAnywhere(access.data, 'reports.view');
  const agreements = path === '/timekeeping/agreements' && access.data?.financeView === true;
  const go = (to: string) => {
    if (window.location.pathname !== to) navigate(to);
  };
  return (
    <div className="mx-auto grid w-full gap-2.5 p-2.5 sm:p-4">
      <h1 className="text-2xl font-semibold">Billing</h1>
      <nav aria-label="Billing sections" className="flex gap-1 md:hidden">
        {subMenuFor('/timekeeping', access.data)?.items.map((i) => (
          <button
            key={i.path}
            type="button"
            aria-current={path === i.path ? 'page' : undefined}
            onClick={() => go(i.path)}
            className={cn(
              'rounded-md px-2 py-2 text-left text-sm',
              path === i.path
                ? 'bg-accent font-medium text-accent-foreground'
                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
            )}
          >
            {i.label}
          </button>
        ))}
      </nav>
      {report ? (
        <TimeReportPage />
      ) : sla ? (
        <SlaReportPage />
      ) : agreements ? (
        <AgreementsPage />
      ) : (
        <TimesheetPage
          userId={user.id}
          userName={user.displayName}
          overtime={path === '/timekeeping/overtime'}
        />
      )}
    </div>
  );
}
