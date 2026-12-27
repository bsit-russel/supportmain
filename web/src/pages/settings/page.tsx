import type { AuthUser, UpdateUserSettings, UserSettings } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Monitor, Network, ShieldCheck } from 'lucide-react';
import { FormError } from '@/components/auth-layout';
import { useAccess } from '@/lib/access';
import { AdminPage } from '@/pages/admin/admin';
import { DesktopSettings } from '@/pages/settings/desktop';
import { ReadOnlyOrganogram } from '@/pages/settings/organogram';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import { subMenuFor } from '@/lib/sub-menu';
import { USER_SETTINGS_KEY, useUserSettings } from '@/lib/user-settings';
import { cn } from '@/lib/utils';

type SectionId = 'accessibility' | 'admin' | 'organogram' | 'desktop';

function Accessibility() {
  const queryClient = useQueryClient();
  const settings = useUserSettings();
  const save = useMutation({
    mutationFn: (next: UpdateUserSettings) =>
      api<UserSettings>('/user-settings', { method: 'PUT', body: JSON.stringify(next) }),
    onSuccess: (saved) => queryClient.setQueryData(USER_SETTINGS_KEY, saved),
  });
  const native = settings.data?.nativeScrollbars === true;
  return (
    <section className="grid gap-2.5" aria-labelledby="settings-accessibility">
      <h2 id="settings-accessibility" className="text-lg font-medium">
        Accessibility
      </h2>
      <label className="flex items-start gap-2 rounded-md border p-2">
        <input
          type="checkbox"
          role="switch"
          className="mt-1 size-4 accent-teal-600"
          checked={native}
          disabled={settings.isPending || save.isPending}
          onChange={(e) => save.mutate({ nativeScrollbars: e.target.checked })}
        />
        <span className="grid gap-0.5">
          <span className="text-sm font-medium">Use my browser’s scrollbars</span>
          <span className="text-sm text-muted-foreground">
            SupportMain normally shows slim scrollbars that are always visible and widen while you
            scroll. Turn this on to use your browser’s own instead. It follows you to any computer
            you sign in on.
          </span>
        </span>
      </label>
      <FormError error={settings.error ?? save.error} />
    </section>
  );
}

/** The signed-in person's own settings, open to everyone. Admin is a section for admins only. */
export function SettingsPage({ user, path }: { user: AuthUser; path: string }) {
  const access = useAccess();
  const section: SectionId =
    path === '/settings/admin'
      ? 'admin'
      : path === '/settings/organogram'
        ? 'organogram'
        : path === '/settings/desktop'
          ? 'desktop'
          : 'accessibility';
  const go = (to: string) => {
    if (window.location.pathname !== to) navigate(to);
  };
  const item = (active: boolean) =>
    cn(
      'flex items-center gap-2 rounded-md px-2 py-2 text-left text-sm',
      active
        ? 'bg-accent font-medium text-accent-foreground'
        : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
    );
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-2.5 p-2.5 sm:p-4">
      <h1 className="text-2xl font-semibold">Settings</h1>
      <div className="grid gap-4">
        <nav aria-label="Settings sections" className="flex gap-1 md:hidden">
          {subMenuFor('/settings', access.data)?.items.map((i) => (
            <button
              key={i.path}
              type="button"
              aria-current={path === i.path ? 'page' : undefined}
              onClick={() => go(i.path)}
              className={item(path === i.path)}
            >
              {i.icon === 'shield' && <ShieldCheck className="size-4" aria-hidden />}
              {i.icon === 'users' && <Network className="size-4" aria-hidden />}
              {i.icon === 'desktop' && <Monitor className="size-4" aria-hidden />}
              {i.label}
            </button>
          ))}
        </nav>
        <div>
          {section === 'accessibility' && <Accessibility />}
          {section === 'desktop' && <DesktopSettings />}
          {section === 'organogram' && <ReadOnlyOrganogram />}
          {section === 'admin' && <AdminPage me={user} embedded />}
        </div>
      </div>
    </div>
  );
}
