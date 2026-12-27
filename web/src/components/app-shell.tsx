import type { MeResponse } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Building2,
  House,
  Inbox,
  CalendarDays,
  Users,
  Info,
  Keyboard,
  CircleCheck,
  Clock,
  LogOut,
  Menu as MenuIcon,
  Network,
  Monitor,
  PersonStanding,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Settings,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { AboutDialog } from '@/components/about-dialog';
import { Logo } from '@/components/logo';
import { NotificationBell } from '@/components/notification-bell';
import { CustomStatusDialog } from '@/components/custom-status-dialog';
import { ShortcutsDialog } from '@/components/shortcuts-dialog';
import { ThemeToggle } from '@/components/theme-toggle';
import { IdleWarning } from '@/components/idle-warning';
import { UnsavedDialog } from '@/components/unsaved-dialog';
import { Button } from '@/components/ui/button';
import { Menu } from '@/components/ui/menu';
import { AvatarStatus, StatusDot } from '@/components/status-dot';
import { STATUS_LABEL, useChoosePresence, useMyPresence } from '@/lib/presence';
import { reconnectRealtime, useRealtime } from '@/lib/realtime';
import { disablePush } from '@/lib/push';
import { useShortcut, useShortcutKeys } from '@/lib/shortcuts';
import { usePoolCount } from '@/lib/tickets';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { navigate } from '@/lib/navigation';
import { subMenuFor } from '@/lib/sub-menu';
import { useApplyUserSettings } from '@/lib/user-settings';
import { cn } from '@/lib/utils';

function NavLink({
  path,
  current,
  onGo,
  icon,
  compact = false,
  badge,
  children,
}: {
  path: string;
  current: string;
  onGo: (path: string) => void;
  icon: ReactNode;
  /** Only the icon shows; the name is the tooltip and is still read out. */
  compact?: boolean;
  /** A count shown beside the name (hidden when zero). */
  badge?: number;
  children: string;
}) {
  // A link with a view in it (the pool) isn't marked: the Tickets link covers the page.
  const active = path.includes('?')
    ? false
    : path === '/'
      ? current === '/'
      : current === path || current.startsWith(`${path}/`);
  return (
    <a
      href={path}
      aria-current={active ? 'page' : undefined}
      title={compact ? children : undefined}
      onClick={(e) => {
        e.preventDefault();
        onGo(path);
      }}
      className={cn(
        'relative flex items-center gap-2 rounded-md py-2 text-sm [&_svg]:size-4 [&_svg]:shrink-0',
        compact ? 'justify-center px-2' : 'px-2',
        active
          ? 'bg-accent font-medium text-accent-foreground'
          : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
      )}
    >
      {icon}
      <span className={compact ? 'sr-only' : 'truncate'}>{children}</span>
      {badge ? (
        <span
          className={cn(
            'rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground',
            compact ? 'absolute top-0 right-0 translate-x-1' : 'ml-auto',
          )}
          aria-label={`${badge} waiting`}
        >
          {badge}
        </span>
      ) : null}
    </a>
  );
}

/**
 * The frame around every signed-in page: a header with the theme and the person's menu, and
 * the navigation down the side (behind a menu button on small screens).
 */
export function AppShell({
  me,
  path,
  children,
}: {
  me: MeResponse;
  path: string;
  children: ReactNode;
}) {
  const user = me.user;
  const queryClient = useQueryClient();
  const access = useAccess();
  const myPresence = useMyPresence();
  const choosePresence = useChoosePresence();
  const chosenNow = myPresence.data?.chosen ?? 'online';
  const [customStatus, setCustomStatus] = useState<'away' | 'dnd' | null>(null);
  const signOut = useMutation({
    mutationFn: async () => {
      // This browser stops getting alerts for this person's tickets once they sign out.
      await disablePush().catch(() => undefined);
      await api<void>('/auth/logout', { method: 'POST' });
    },
    onSettled: () => {
      queryClient.setQueryData(['me'], null);
      // Forget everything the signed-in person could see.
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    },
  });

  const stopViewing = useMutation({
    mutationFn: () => api<void>('/view-as/stop', { method: 'POST' }),
    onSuccess: async () => {
      reconnectRealtime();
      navigate('/settings/admin');
      // Everything shown was the other person's view: load it all again as yourself.
      await queryClient.invalidateQueries();
    },
  });

  const [menuOpen, setMenuOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1');
      } catch {
        // Not remembered this time; the sidebar still works.
      }
      return !c;
    });
  };
  const go = (to: string) => {
    setMenuOpen(false);
    navigate(to);
  };

  useRealtime();
  useApplyUserSettings();
  // The pool is the coordinators' main job; others reach it from the Tickets page.
  const assigns = access.data?.coordinator === true;
  const pool = usePoolCount(assigns);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useShortcut('help', () => setShortcutsOpen(true));
  useShortcutKeys(assigns);

  const nav = (compact: boolean) => (
    <nav className="grid gap-1" aria-label="Main">
      <NavLink path="/" current={path} onGo={go} icon={<House />} compact={compact}>
        Home
      </NavLink>
      {canAnywhere(access.data, 'tickets.work') && (
        <NavLink path="/tickets" current={path} onGo={go} icon={<Inbox />} compact={compact}>
          Tickets
        </NavLink>
      )}
      {assigns && (
        <NavLink
          path="/tickets?view=unassigned"
          current={path}
          onGo={go}
          icon={<Users />}
          compact={compact}
          badge={pool.data?.count}
        >
          Unassigned pool
        </NavLink>
      )}
      <NavLink path="/tasks" current={path} onGo={go} icon={<CircleCheck />} compact={compact}>
        Tasks
      </NavLink>
      {canAnywhere(access.data, 'tickets.work') && (
        <NavLink
          path="/calendar"
          current={path}
          onGo={go}
          icon={<CalendarDays />}
          compact={compact}
        >
          Calendar
        </NavLink>
      )}
      {canAnywhere(access.data, 'tickets.work') && (
        <NavLink path="/customers" current={path} onGo={go} icon={<Building2 />} compact={compact}>
          Customers
        </NavLink>
      )}
      {canAnywhere(access.data, 'tickets.work') && (
        <NavLink path="/timekeeping" current={path} onGo={go} icon={<Clock />} compact={compact}>
          Billing
        </NavLink>
      )}
      <NavLink path="/settings" current={path} onGo={go} icon={<Settings />} compact={compact}>
        Settings
      </NavLink>
    </nav>
  );

  return (
    <div className="relative flex h-svh flex-col overflow-hidden">
      <IdleWarning idleMinutes={me.idleMinutes} />
      <UnsavedDialog />
      {me.viewingAs && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-center gap-2 bg-amber-100 px-2.5 py-2 text-sm text-amber-950 dark:bg-amber-900 dark:text-amber-50"
        >
          <span>
            You are viewing SupportMain as <strong>{user.displayName}</strong>. This is read-only:
            nothing can be changed.
          </span>
          <Button
            size="default"
            variant="outline"
            className="h-7 bg-transparent"
            disabled={stopViewing.isPending}
            onClick={() => stopViewing.mutate()}
          >
            Stop viewing as {user.displayName}
          </Button>
        </div>
      )}
      <header className="flex items-center justify-between gap-2 border-b px-2.5 py-2 sm:px-4">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label={menuOpen ? 'Close the menu' : 'Open the menu'}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((o) => !o)}
          >
            {menuOpen ? <X /> : <MenuIcon />}
          </Button>
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              go('/');
            }}
            className="flex items-center gap-2 font-semibold"
            aria-label="SupportMain home"
          >
            <Logo className="size-6" title="" />
            SupportMain
          </a>
        </div>
        <div className="flex items-center gap-1">
          <NotificationBell />
          <ThemeToggle />
          <Menu
            label="Your menu"
            header={
              <>
                <p className="font-medium">{user.displayName}</p>
                <p className="truncate text-xs text-muted-foreground">{user.email}</p>
              </>
            }
            items={[
              ...(['online', 'away', 'lunch', 'dnd'] as const).map((status, i) => ({
                label:
                  status === 'lunch' && myPresence.data?.lunchUsedToday && chosenNow !== 'lunch'
                    ? 'Lunch (already used today)'
                    : STATUS_LABEL[status],
                heading: i === 0 ? 'Status' : undefined,
                icon: <StatusDot status={status} label={false} />,
                checked: chosenNow === status,
                onSelect: () => {
                  if (status === 'lunch' && myPresence.data?.lunchUsedToday) return;
                  choosePresence.mutate(status);
                },
              })),
              ...(
                [
                  ['away', 'Away for…'],
                  ['dnd', 'Do not disturb for…'],
                ] as const
              ).map(([status, label]) => ({
                label,
                icon: <StatusDot status={status} label={false} />,
                onSelect: () => undefined,
                children: [
                  ...(
                    [
                      [15, '15 minutes'],
                      [30, '30 minutes'],
                      [60, '1 hour'],
                    ] as const
                  ).map(([minutes, text]) => ({
                    label: text,
                    onSelect: () => choosePresence.mutate({ status, minutes }),
                  })),
                  { label: 'Custom…', onSelect: () => setCustomStatus(status) },
                ],
              })),
              {
                label: myPresence.data?.until
                  ? `Reset status (ends ${new Date(myPresence.data.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
                  : 'Reset status',
                icon: <RotateCcw className="size-4" />,
                onSelect: () => {
                  if (chosenNow !== 'online') choosePresence.mutate('online');
                },
              },
              {
                label: 'Your account',
                icon: <UserRound className="size-4" />,
                onSelect: () => go('/account'),
              },
              {
                label: 'Keyboard shortcuts',
                icon: <Keyboard className="size-4" />,
                onSelect: () => setShortcutsOpen(true),
              },
              {
                label: 'About SupportMain',
                icon: <Info className="size-4" />,
                onSelect: () => setAboutOpen(true),
              },
              {
                label: 'Sign out',
                icon: <LogOut className="size-4" />,
                onSelect: () => signOut.mutate(),
              },
            ]}
            trigger={({ open, toggle }) => (
              <Button
                variant="ghost"
                className="max-w-48 gap-2 px-2"
                aria-haspopup="menu"
                aria-expanded={open}
                aria-label={`Your menu: ${user.displayName}`}
                onClick={toggle}
              >
                <span className="relative flex size-7 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                  {initials(user.displayName)}
                  <AvatarStatus status={myPresence.data?.status} />
                </span>
                <span className="hidden truncate sm:inline">{user.displayName}</span>
              </Button>
            )}
          />
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside
          className={cn(
            'hidden shrink-0 flex-col justify-between gap-2 overflow-y-auto border-r p-2 md:flex',
            collapsed ? 'w-14' : 'w-44',
          )}
        >
          {nav(collapsed)}
          <Button
            variant="ghost"
            size="icon"
            className={cn('text-muted-foreground', collapsed ? 'self-center' : 'self-end')}
            aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
            aria-expanded={!collapsed}
            title={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
            onClick={toggleCollapsed}
          >
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </Button>
        </aside>
        <SubMenuPanel path={path} access={access.data} onGo={go} />
        {menuOpen && (
          <div className="fixed inset-x-0 top-[3.25rem] z-40 border-b bg-background p-2 shadow-md md:hidden">
            {nav(false)}
          </div>
        )}
        <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">{children}</main>
      </div>
      {customStatus && (
        <CustomStatusDialog
          title={customStatus === 'away' ? 'Away for…' : 'Do not disturb for…'}
          onPick={(minutes) => choosePresence.mutate({ status: customStatus, minutes })}
          onClose={() => setCustomStatus(null)}
        />
      )}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
    </div>
  );
}

/**
 * A second menu that slides out beside the main one on pages with sub-pages (Settings). It
 * stays mounted so it can slide back in when the person leaves; the page itself shows these
 * choices as tabs on small screens, where there is no room beside the main menu.
 */
function SubMenuPanel({
  path,
  access,
  onGo,
}: {
  path: string;
  access: ReturnType<typeof useAccess>['data'];
  onGo: (to: string) => void;
}) {
  const menu = subMenuFor(path, access);
  // Remember the last menu so its contents stay visible while it slides closed.
  const [last, setLast] = useState(menu);
  const signature = menu ? `${menu.title}:${menu.items.map((i) => i.path).join(',')}` : '';
  const [seen, setSeen] = useState(signature);
  if (menu && signature !== seen) {
    setSeen(signature);
    setLast(menu);
  }
  const shown = menu ?? last;
  return (
    <aside
      aria-hidden={menu ? undefined : true}
      className={cn(
        'hidden shrink-0 overflow-hidden border-r transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none md:block',
        menu ? 'w-48 opacity-100' : 'w-0 border-r-0 opacity-0',
      )}
    >
      {shown && (
        <nav aria-label={`${shown.title} menu`} className="grid w-48 content-start gap-1 p-2">
          <p className="px-2 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {shown.title}
          </p>
          {shown.items.map((item) => (
            <a
              key={item.path}
              href={item.path}
              tabIndex={menu ? undefined : -1}
              aria-current={path === item.path ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault();
                onGo(item.path);
              }}
              className={cn(
                'flex items-center gap-2 rounded-md px-2 py-2 text-sm [&_svg]:size-4 [&_svg]:shrink-0',
                path === item.path
                  ? 'bg-accent font-medium text-accent-foreground'
                  : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
              )}
            >
              {item.icon === 'shield' && <ShieldCheck aria-hidden />}
              {item.icon === 'users' && <Network aria-hidden />}
              {item.icon === 'accessibility' && <PersonStanding aria-hidden />}
              {item.icon === 'desktop' && <Monitor aria-hidden />}
              {item.label}
            </a>
          ))}
        </nav>
      )}
    </aside>
  );
}

const COLLAPSED_KEY = 'supportmain.sidebar-collapsed';

/** Whether this browser last left the sidebar collapsed. */
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** Up to two initials for the avatar, such as "AV" for Anika van der Merwe. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = words[0]![0]!;
  const last = words.length > 1 ? words[words.length - 1]![0]! : '';
  return (first + last).toUpperCase();
}
