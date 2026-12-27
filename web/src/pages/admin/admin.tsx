import type { AuthUser, WizardView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useEffect, useState } from 'react';
import { canAnywhere, seesAdmin, useAccess } from '@/lib/access';
import { leaveIfSure } from '@/lib/unsaved';
import { cn } from '@/lib/utils';
import { AuditTab } from './audit';
import { MailTab } from './mail';
import { PeopleTab } from './people';
import { SetupTab } from '@/pages/setup-wizard/page';
import { SiteSection, SsoProviderSection } from '@/pages/setup-wizard/sections';
import { SettingsTab } from './settings';
import { SlaTab } from './sla';
import { TeamsTab } from './teams';
import { TimeTab } from './time';
import { AppearanceTab } from './appearance';
import { BackupsTab } from './backups';
import { UpdatesTab } from './updates';

type Tab =
  | 'teams'
  | 'people'
  | 'audit'
  | 'settings'
  | 'sla'
  | 'mail'
  | 'site'
  | 'sso'
  | 'time'
  | 'appearance'
  | 'backups'
  | 'updates'
  | 'setup';
const TABS: Tab[] = [
  'teams',
  'people',
  'audit',
  'settings',
  'sla',
  'mail',
  'site',
  'sso',
  'time',
  'appearance',
  'backups',
  'updates',
  'setup',
];

/** A tab named in the address; the old ?tab=microsoft link opens SSO Provider. */
function asTab(wanted: string | null): Tab | null {
  const name = wanted === 'microsoft' ? 'sso' : wanted;
  return TABS.includes(name as Tab) ? (name as Tab) : null;
}

/** Admin screens: the management tree and the people in it. */
export function AdminPage({ me, embedded = false }: { me: AuthUser; embedded?: boolean }) {
  const access = useAccess();
  // Opened from an old link, such as /admin?tab=mail.
  const [tab, setTab] = useState<Tab | null>(() => {
    const wanted = new URLSearchParams(window.location.search).get('tab');
    return asTab(wanted);
  });
  // A link to another tab while Admin is already open (the bell's mail alert) changes only the
  // address: follow it.
  useEffect(() => {
    const follow = () => {
      const wanted = asTab(new URLSearchParams(window.location.search).get('tab'));
      if (wanted) setTab(wanted);
    };
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);
  const settingsAllowed = canAnywhere(access.data, 'organisation.configure');
  const wizard = useQuery({
    queryKey: ['setup-wizard'],
    queryFn: () => api<WizardView>('/setup-wizard'),
    enabled: settingsAllowed,
  });
  // Seen while setup was unfinished: the Setup tab then stays until another tab is chosen, so it
  // doesn't vanish under you when the last step is ticked.
  const [sawSetup, setSawSetup] = useState(false);
  if (wizard.data?.complete === false && !sawSetup) setSawSetup(true);
  if (access.isPending) return null;
  if (!seesAdmin(access.data)) {
    return (
      <p className="p-4 text-center text-muted-foreground">
        There is nothing here for you to manage.
      </p>
    );
  }
  const peopleVisible = canAnywhere(access.data, 'people.manage');
  const settingsVisible = canAnywhere(access.data, 'organisation.configure');
  // Someone who only manages shared canned responses sees just the Mail tab, limited to those.
  const responsesVisible = canAnywhere(access.data, 'responses.manage');
  const treeVisible = peopleVisible || canAnywhere(access.data, 'tree.manage');
  // The platform's own settings (mail, site address, SSO Provider) sit at the far right.
  const tabs: { id: Tab; label: string; show: boolean }[] = [
    // Hidden once every step is done or skipped (it stays while it is the open tab, so it
    // doesn't vanish under you, and the address ?tab=setup still opens it, for example to
    // renew the Microsoft client secret). While setup is unfinished it is the first tab and
    // the one that opens by default.
    {
      id: 'setup',
      label: 'Setup',
      show: settingsVisible && (tab === 'setup' || (tab === null && sawSetup)),
    },
    { id: 'teams', label: 'Departments and teams', show: treeVisible },
    { id: 'people', label: 'People', show: peopleVisible },
    { id: 'audit', label: 'Audit log', show: peopleVisible },
    { id: 'settings', label: 'User Settings', show: settingsVisible },
    { id: 'sla', label: 'SLA', show: settingsVisible },
    { id: 'time', label: 'Time', show: settingsVisible || canAnywhere(access.data, 'tree.manage') },
    { id: 'mail', label: 'Mail', show: settingsVisible || responsesVisible },
    { id: 'site', label: 'Site', show: settingsVisible },
    { id: 'sso', label: 'SSO Provider', show: settingsVisible },
    { id: 'appearance', label: 'Appearance', show: settingsVisible },
    { id: 'backups', label: 'Backups', show: settingsVisible },
    { id: 'updates', label: 'Updates', show: settingsVisible },
  ];
  const visible = tabs.filter((t) => t.show);
  const current: Tab = visible.find((t) => t.id === tab)?.id ?? visible[0]!.id;

  return (
    <div className={cn('grid w-full gap-2.5', !embedded && 'mx-auto max-w-5xl p-2.5 sm:p-4')}>
      {embedded ? (
        <h2 className="text-lg font-medium">Admin</h2>
      ) : (
        <h1 className="text-2xl font-semibold">Admin</h1>
      )}
      <div role="tablist" className="flex gap-1 border-b">
        {visible.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={current === t.id}
            onClick={() => leaveIfSure(() => setTab(t.id))}
            className={cn(
              '-mb-px border-b-2 px-2 py-2 text-sm',
              current === t.id
                ? 'border-primary font-medium'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      {current === 'people' ? (
        <PeopleTab me={me} access={access.data!} />
      ) : current === 'audit' ? (
        <AuditTab />
      ) : current === 'settings' ? (
        <SettingsTab />
      ) : current === 'sla' ? (
        <SlaTab />
      ) : current === 'site' ? (
        <SiteSection />
      ) : current === 'sso' ? (
        <SsoProviderSection />
      ) : current === 'appearance' ? (
        <AppearanceTab />
      ) : current === 'backups' ? (
        <BackupsTab />
      ) : current === 'updates' ? (
        <UpdatesTab />
      ) : current === 'setup' ? (
        <SetupTab />
      ) : current === 'time' ? (
        <TimeTab />
      ) : current === 'mail' ? (
        <MailTab limited={!settingsVisible} />
      ) : (
        <TeamsTab access={access.data!} />
      )}
    </div>
  );
}
