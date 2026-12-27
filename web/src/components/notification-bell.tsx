import { useMyPresence } from '@/lib/presence';
import type { NotificationList, NotificationView, PushStatus } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellOff, BellRing } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { SLA_TINT } from '@/components/priority-text';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { timeAgo } from '@/lib/devices';
import { navigate } from '@/lib/navigation';
import { askToNotify, playReminderSound } from '@/lib/reminders';
import { currentSubscription, disablePush, enablePush, pushSupported } from '@/lib/push';
import { cn } from '@/lib/utils';

const KEY = ['notifications'];

/** An SLA warning shows as "SLA: T-12" with the ticket number in the warning's colour. */
function NotificationTitle({ n }: { n: NotificationView }) {
  const sla = n.kind === 'sla' ? /^SLA (yellow|amber|breached): (.+)$/.exec(n.title) : null;
  if (!sla) return <>{n.title}</>;
  const level = sla[1] === 'yellow' ? 'amber' : sla[1] === 'amber' ? 'red' : 'breached';
  return (
    <>
      SLA: <span className={cn('font-semibold', SLA_TINT[level])}>{sla[2]}</span>
    </>
  );
}

/** Opens what a notification is about: the ticket, or the Tasks page for a task reminder. */
function openNotification(n: NotificationView): void {
  if (n.ticketReference) navigate(`/tickets/${n.ticketReference}`);
  else if (n.kind === 'reminder') navigate('/tasks');
  else if (n.kind === 'mail') navigate('/settings/admin?tab=mail');
  else if (n.kind === 'update') navigate('/settings/admin?tab=updates');
  else if (n.kind === 'backup') navigate('/settings/admin?tab=backups');
}

/** The unread count and the list, refreshed when the server says something arrived (no polling). */
export function useNotifications() {
  return useQuery({ queryKey: KEY, queryFn: () => api<NotificationList>('/notifications') });
}

/** Browser push on this device: whether it is on, and a switch to change it. */
function PushSwitch() {
  const status = useQuery({
    queryKey: ['push-status'],
    queryFn: () => api<PushStatus>('/notifications/push'),
    staleTime: Infinity,
  });
  const subscribed = useQuery({
    queryKey: ['push-subscribed'],
    queryFn: async () => (await currentSubscription()) !== null,
    staleTime: Infinity,
  });
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: async () => {
      if (subscribed.data) await disablePush();
      else await enablePush(status.data!.publicKey!);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['push-subscribed'] }),
  });
  if (!status.data?.enabled || !pushSupported()) return null;
  const blocked = Notification.permission === 'denied';
  return (
    <div className="grid gap-1 border-t p-2 text-sm">
      <Button
        variant="outline"
        size="sm"
        disabled={toggle.isPending || blocked || subscribed.isPending}
        onClick={() => toggle.mutate()}
      >
        {subscribed.data ? <BellOff className="size-4" /> : <BellRing className="size-4" />}
        {subscribed.data
          ? 'Stop alerts when SupportMain is closed'
          : 'Get alerts when SupportMain is closed'}
      </Button>
      {blocked && (
        <p className="text-xs text-muted-foreground">
          This browser is blocking notifications for the site. Allow them in the address bar first.
        </p>
      )}
      <FormError error={toggle.error} />
    </div>
  );
}

/** The bell in the header: unread count, and a list that floats over the page. */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const list = useNotifications();
  const myPresence = useMyPresence();
  const queryClient = useQueryClient();
  const unread = list.data?.unread ?? 0;

  // A new notification while SupportMain is open: a chime, and a desktop popup when the
  // browser allows it. (With alerts switched on, a hidden tab gets the push message instead.)
  const seen = useRef<Set<string> | null>(null);
  const [ringing, setRinging] = useState(false);
  const ringTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (!list.data) return;
    const ids = new Set(list.data.items.map((n) => n.id));
    if (seen.current) {
      const fresh = list.data.items.filter((n) => !n.read && !seen.current!.has(n.id));
      if (fresh.length && myPresence.data?.chosen !== 'dnd') {
        // With the desktop app watching, its card rings and pops up; the bell only swings.
        const onDesktop = list.data.desktopWatching;
        if (!onDesktop) playReminderSound();
        // The bell swings for a few seconds to catch the eye (no popup over the page).
        setRinging(true);
        clearTimeout(ringTimer.current);
        ringTimer.current = setTimeout(() => setRinging(false), 6000);
        void currentSubscription().then((pushOn) => {
          // A desktop popup only when the tab is hidden (and no push message will show).
          if (onDesktop || !document.hidden || pushOn || typeof Notification === 'undefined')
            return;
          if (Notification.permission !== 'granted') return;
          for (const n of fresh.slice(0, 3)) {
            const popup = new Notification(n.title, { body: n.body, tag: n.id });
            popup.onclick = () => {
              window.focus();
              openNotification(n);
              popup.close();
            };
          }
        });
      }
    }
    seen.current = ids;
  }, [list.data, myPresence.data?.chosen]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const read = useMutation({
    mutationFn: (id: string) => api<void>(`/notifications/${id}/read`, { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
  const readAll = useMutation({
    mutationFn: () => api<void>('/notifications/read-all', { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });

  return (
    <div ref={box} className="relative">
      <Button
        variant="ghost"
        size="icon"
        className="relative"
        aria-label={unread ? `Notifications: ${unread} unread` : 'Notifications'}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          askToNotify();
          setRinging(false);
          setOpen((o) => !o);
        }}
      >
        <Bell className={cn(ringing && 'motion-safe:animate-[bell-ring_0.9s_ease-in-out_6]')} />
        {unread > 0 && (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-4 font-semibold text-white"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </Button>
      {open && (
        <div
          role="dialog"
          aria-label="Notifications"
          className="absolute right-0 z-50 mt-1 grid w-[min(24rem,calc(100vw-1rem))] rounded-md border bg-card text-card-foreground shadow-md"
        >
          <div className="flex items-center justify-between border-b px-2 py-2">
            <h2 className="text-sm font-semibold">Notifications</h2>
            <Button
              variant="ghost"
              size="sm"
              disabled={unread === 0 || readAll.isPending}
              onClick={() => readAll.mutate()}
            >
              Mark all read
            </Button>
          </div>
          <ul className="max-h-96 divide-y overflow-y-auto">
            {(list.data?.items ?? []).length === 0 && (
              <li className="p-2.5 text-center text-sm text-muted-foreground">
                Nothing yet. You will see tickets given to you, replies and escalations here.
              </li>
            )}
            {(list.data?.items ?? []).map((n) => (
              <li key={n.id}>
                <button
                  type="button"
                  className={cn(
                    'relative grid w-full gap-0.5 px-2 py-2 text-left text-sm hover:bg-accent/50',
                    !n.read && 'bg-accent/30',
                  )}
                  onClick={() => {
                    if (!n.read) read.mutate(n.id);
                    setOpen(false);
                    openNotification(n);
                  }}
                >
                  {/* A filled teal dot in the top right marks an unread one, so titles line up. */}
                  {!n.read && (
                    <span
                      title="Unread"
                      data-unread="true"
                      className="absolute top-3 right-3 size-2 rounded-full bg-teal-600 dark:bg-teal-400"
                    />
                  )}
                  <span className={cn('pr-5', !n.read && 'font-semibold')}>
                    <NotificationTitle n={n} />
                  </span>
                  {n.body && <span className="text-muted-foreground">{n.body}</span>}
                  <span className="text-xs text-muted-foreground" title={n.createdAt}>
                    {timeAgo(n.createdAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <PushSwitch />
        </div>
      )}
    </div>
  );
}
